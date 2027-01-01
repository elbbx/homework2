import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { dualReviewTemplate } from './custom-config.mjs';
import { forkFromNode } from './rerun.mjs';
import { demo, workflow } from './workflow.mjs';

const accept = JSON.stringify({ approved: true, issues: [] });
const reject = JSON.stringify({ approved: false, issues: ['修订验收条件'] });

for (const selected of ['features', 'quality']) {
  test('局部重跑 ' + selected + '：父运行两轮后仍可拒绝、返工并由两人重新验收', async () => {
    const parent = await workflow({ task: '双审查', config: dualReviewTemplate(), call: demo });
    assert.equal(parent.status, 'completed');
    assert.deepEqual([parent.attempts.features, parent.attempts.quality], [2, 2]);
    const original = structuredClone(parent);
    const sibling = selected === 'features' ? 'quality' : 'features';
    const active = forkFromNode(parent, selected);
    const calls = [];
    let pendingDecision;
    const child = await workflow({ initial: active, checkpoint: s => {
      if (!pendingDecision && s.outputs[selected]) pendingDecision = s;
    }, call: (a, input) => {
      const data = JSON.parse(input);
      calls.push(a.id);
      if (a.id === 'code') {
        assert.equal(data.previousOutput, parent.outputs.code);
        assert.deepEqual(Object.keys(data.feedback), [selected]);
      }
      return demo(a, input);
    } });
    assert.equal(child.status, 'completed', child.error);
    assert.deepEqual(calls, [selected, 'code', 'features', 'quality']);
    assert.equal(child.outputs.requirements, parent.outputs.requirements);
    assert.equal(child.events.filter(e => e.type === 'loop').length, 1);
    assert.equal(child.events.filter(e => e.type === 'done' && e.agent === sibling).length, 1);
    assert.notEqual(child.id, parent.id);
    assert.equal(child.parentId, parent.id);
    assert.deepEqual(parent, original);
    // Interrupted checkpoints written before the fork-local baseline was introduced.
    assert.ok(pendingDecision);
    delete pendingDecision.inheritedReviewAttempts;
    const restored = await workflow({ initial: pendingDecision, call: demo });
    assert.equal(restored.status, 'completed', restored.error);
    // A fork of a fork must not inherit either child's spent review budget.
    const again = await workflow({ initial: forkFromNode(child, sibling), call: demo });
    assert.equal(again.status, 'completed', again.error);
    assert.equal(again.parentId, child.id);
  });
}

test('fork 保留有效兄弟产物；发生返工后，每个审查限额仍有效，中途恢复不能刷新它', async () => {
  const config = dualReviewTemplate();
  config.nodes.find(n => n.id === 'quality').maxRounds = 1;
  config.nodes.find(n => n.id === 'features').maxRounds = 3;
  const parent = await workflow({ task: '预算', config, call: a => a.nodeType === 'review' ? accept : '原产物' });
  const makeFork = () => forkFromNode(parent, 'features');
  const reused = await workflow({ initial: makeFork(), call: a => {
    assert.equal(a.id, 'features');
    return accept;
  } });
  assert.equal(reused.status, 'completed');
  assert.equal(reused.outputs.quality, parent.outputs.quality);

  let saved;
  const calls = [];
  const call = a => {
    calls.push(a.id);
    return a.id === 'features' ? reject : a.id === 'quality' ? accept : '已根据意见修改';
  };
  const failed = await workflow({ initial: makeFork(), call, checkpoint: s => {
    if (!saved && s.events.some(e => e.type === 'done' && e.agent === 'quality')) saved = s;
  } });
  assert.deepEqual(calls, ['features', 'code', 'features', 'quality']);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryable, false);
  assert.match(failed.error, /质量审查达到1轮/);
  assert.ok(saved);
  calls.length = 0;
  const resumed = await workflow({ initial: saved, call });
  assert.equal(resumed.retryable, false);
  assert.equal(resumed.error, failed.error);
  assert.deepEqual(calls, []);
});

const node = (id, dependsOn = []) => ({
  id, name: id, type: 'agent', role: '核查员-' + id, prompt: '独立完成' + id, dependsOn,
});

test('首批持久化中的取消不会提前调用模型', async () => {
  for (const config of [{}, { kind: 'custom', nodes: [node('one'), node('two')] }]) {
    const saving = Promise.withResolvers(), gate = Promise.withResolvers();
    const control = new AbortController();
    let calls = 0;
    const pending = workflow({ task: '保存时取消', config, signal: control.signal,
      checkpoint: async () => { saving.resolve(); await gate.promise; },
      call: () => { calls++; return '不应调用'; },
    });
    await saving.promise;
    control.abort(new Error('取消'));
    gate.resolve();
    const result = await pending;
    assert.equal(calls, 0);
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(result.outputs, {});
  }
});

// Launch the actual server entry point from an isolated copy, never touching code/data or .env.
async function launch(dir, modelBase) {
  const env = { PORT: '0', OPEN_BROWSER: '0', OLLAMA_BASE_URL: modelBase };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, [join(dir, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    return exited;
  };
  try {
    const rl = createInterface({ input: child.stdout });
    const [line] = await once(rl, 'line', { signal: AbortSignal.timeout(10000) });
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(url, line);
    return { url, stop };
  } catch (err) { await stop(); throw err; }
}

const post = (url, body) => fetch(url + '/api/run', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const get = async (url, path) => {
  const reply = await fetch(url + path);
  assert.equal(reply.status, 200);
  return reply.json();
};

for (const [label, config, roots, order] of [
  ['内置', {}, ['requirements'], ['requirements', 'design', 'testplan', 'code', 'review']],
  ['自定义并行', { kind: 'custom', nodes: [node('left'), node('right'), node('merge', ['left', 'right'])] },
    ['left', 'right'], ['left', 'right', 'merge']],
]) {
  test('HTTP ' + label + '：首批模型未响应就强制退出进程，历史可查，重启同 ID 完成', { timeout: 30000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hw2-inflight-')), apps = [];
    const requests = [], entered = Promise.withResolvers();
    let stall = true;
    // Protocol fixture: retain requests without sending any bytes until the first process dies.
    const model = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks));
      const input = JSON.parse(messages.at(-1).content);
      requests.push({ node: input.nodeId, system: messages[0].content });
      if (stall) {
        if (requests.length === roots.length) entered.resolve();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
        role: 'assistant', content: input.nodeId === 'review' ? accept : input.nodeId + '产物',
      } }] }));
    });
    try {
      const src = new URL('./', import.meta.url);
      for (const name of (await readdir(src)).filter(n => n.endsWith('.mjs') && !n.endsWith('.test.mjs')))
        await copyFile(new URL(name, src), join(dir, name));
      model.listen(0, '127.0.0.1');
      await once(model, 'listening');
      const base = 'http://127.0.0.1:' + model.address().port + '/v1';
      const first = await launch(dir, base);
      apps.push(first);
      const input = { task: '真实进程重启', provider: 'ollama', model: 'offline-probe', workflow: config };
      const reply = await post(first.url, input);
      assert.equal(reply.status, 200);
      const draining = reply.text().catch(() => {}); // Expected: abrupt stream close.
      await entered.promise;
      const list = await get(first.url, '/api/history?summary=1');
      assert.equal(list.length, 1, '首批请求均未响应时必须已可查');
      const id = list[0].id;
      const running = await get(first.url, '/api/history/' + id);
      assert.equal(running.status, 'running');
      assert.deepEqual(running.outputs, {});
      for (const r of roots) {
        assert.equal(running.nodeStates[r].status, 'running');
        assert.ok(running.events.some(e => e.type === 'start' && e.agent === r));
      }
      if (config.kind === 'custom') assert.deepEqual(running.batch, roots);
      // HTTP attempt evidence is checkpointed while the request is in flight.
      // The immediate GET and the next disk read may otherwise observe adjacent
      // valid snapshots. Wait for every stalled root's attempt to be persisted;
      // no response or downstream operation can advance this batch yet.
      let persisted = running;
      const allAttempts = (s) => roots.every(r =>
        s.events.some(e => e.type === 'http-attempt' && e.agent === r));
      const until = Date.now() + 5000;
      while (!allAttempts(persisted) && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 10));
        persisted = await get(first.url, '/api/history/' + id);
      }
      assert.ok(allAttempts(persisted), '每个首批真实 HTTP 尝试都应有持久化证据');
      assert.equal(persisted.status, 'running');
      assert.deepEqual(persisted.outputs, {});
      assert.deepEqual(persisted.nodeStates, running.nodeStates);
      assert.deepEqual(persisted.events.slice(0, running.events.length), running.events);
      assert.deepEqual(JSON.parse(await readFile(join(dir, 'data', 'runs', id + '.json'), 'utf8')), persisted);
      const [exitCode, signal] = await first.stop();
      if (process.platform !== 'win32') assert.equal(signal, 'SIGKILL');
      await draining;
      stall = false;
      requests.length = 0;
      const second = await launch(dir, base);
      apps.push(second);
      const interrupted = await get(second.url, '/api/history/' + id);
      assert.equal(interrupted.status, 'interrupted');
      for (const r of roots) assert.equal(interrupted.nodeStates[r].status, 'interrupted');
      const resumed = await post(second.url, { ...input, resume: true, resumeId: id });
      assert.equal(resumed.status, 200);
      const state = JSON.parse((await resumed.text()).trim().split('\n').at(-1)).state;
      assert.equal(state.id, id);
      assert.equal(state.status, 'completed', state.error);
      assert.deepEqual(requests.map(r => r.node).sort(), order.slice().sort());
      if (config.kind === 'custom')
        for (const r of requests) assert.ok(r.system.includes('核查员-' + r.node));
      assert.deepEqual(await get(second.url, '/api/history/' + id), state);
      t.diagnostic(JSON.stringify({ entry: 'server.mjs', id, active: roots, before: running.status,
        exitCode, signal, restart: interrupted.status, final: state.status, calls: requests.map(r => r.node) }));
    } finally {
      for (const app of apps) await app.stop();
      model.closeAllConnections();
      if (model.listening) await new Promise(r => model.close(r));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
