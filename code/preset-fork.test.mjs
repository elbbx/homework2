import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWorkflowServer } from './server-app.mjs';
import { report } from './artifacts.mjs';
import * as viewState from './view-state.mjs';

const approval = JSON.stringify({ approved: true, issues: [] });
const rejection = (issue) => JSON.stringify({ approved: false, issues: [issue] });
const config = { parallelPlanning: false, maxRounds: 2 };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hw2-preset-fork-'));
  const calls = [];
  let reply = (data) => data.nodeId === 'review'
    ? (data.round === 1 ? rejection('父运行首拒') : approval)
    : data.nodeId + '-v' + data.round;
  // Exercise the real HTTP server and production chat/completions parser.
  const model = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(JSON.parse(Buffer.concat(chunks)).messages.at(-1).content);
    calls.push(data);
    const content = reply(data);
    res.setHeader('Content-Type', 'application/json');
    if (content === null) {
      res.writeHead(400);
      res.end('{}');
    } else res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const app = await createWorkflowServer({
    storage: pathToFileURL(dir + '/'),
    env: { OLLAMA_BASE_URL: 'http://127.0.0.1:' + model.address().port + '/v1' },
    demoDelay: 1,
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const url = 'http://127.0.0.1:' + app.address().port;
  t.after(async () => {
    for (const server of [app, model]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(dir, { recursive: true, force: true });
  });
  const run = async (extra = {}, expected = 200) => {
    const response = await fetch(url + '/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task: '分支重跑', provider: 'ollama', model: 'protocol-fixture', workflow: config, ...extra,
      }),
    });
    assert.equal(response.status, expected, await response.clone().text());
    return response.status !== 200
      ? response.json()
      : JSON.parse((await response.text()).trim().split('\n').at(-1)).state;
  };
  const sha = async (id) => createHash('sha256').update(await readFile(join(dir, 'runs', id + '.json'))).digest('hex');
  return { calls, run, sha, modelReply: (fn) => { reply = fn; calls.length = 0; } };
}

test('HTTP 内置两轮父记录，仅重审时继承代码原版本与消息记录一致，调用预算从1开始', async (t) => {
  const f = await fixture(t);
  const parent = await f.run();
  assert.equal(parent.status, 'completed', parent.error);
  assert.equal(parent.round, 2);
  const original = await f.sha(parent.id);
  f.modelReply(() => approval);
  const child = await f.run({ resumeId: parent.id, rerunNode: 'review' });
  assert.equal(child.status, 'completed', child.error);
  assert.notEqual(child.id, parent.id);
  assert.equal(child.parentId, parent.id);
  assert.deepEqual(f.calls.map((r) => r.nodeId), ['review']);
  assert.equal(child.outputs.code, 'code-v2');
  assert.equal(child.round, 2);
  assert.equal(child.nodeStates.code.round, 2);
  assert.equal(child.reviewStartRound, 2);
  assert.deepEqual(child.iterations.map((i) => [i.round, i.code]), [[1, 'code-v1'], [2, 'code-v2']]);
  assert.deepEqual(child.messages.filter((m) => m.from === 'code'), parent.messages.filter((m) => m.from === 'code'));
  assert.equal(child.iterations[0].review, undefined);
  assert.equal(f.calls[0].round, 2);
  assert.equal(f.calls[0].reviewRound, 1);
  assert.equal(await f.sha(parent.id), original);
  t.diagnostic(JSON.stringify({ parent: parent.id, child: child.id, parentSha: original, reviewRequest: f.calls[0], childVersions: child.iterations }));
});

test('HTTP 子运行审查首拒后有新预算改稿；分叉再分叉重新计预算；从编码重跑则清空旧工件', async (t) => {
  const f = await fixture(t);
  const parent = await f.run();
  const original = await f.sha(parent.id);
  let reviewCalls = 0;
  f.modelReply((d) => d.nodeId === 'review'
    ? (++reviewCalls === 1 ? rejection('子运行首拒') : approval)
    : d.nodeId + '-v' + d.round);
  const child = await f.run({ resumeId: parent.id, rerunNode: 'review' });
  assert.equal(child.status, 'completed', child.error);
  assert.deepEqual(f.calls.map((r) => [r.nodeId, r.round]), [['review', 2], ['code', 3], ['review', 3]]);
  assert.deepEqual(f.calls.filter((r) => r.nodeId === 'review').map((r) => r.reviewRound), [1, 2]);
  assert.equal(f.calls[1].previousOutput, 'code-v2');
  assert.deepEqual(f.calls[1].feedback, { approved: false, issues: ['子运行首拒'] });
  assert.equal(child.round, 3);
  assert.equal(child.outputs.code, 'code-v3');
  assert.deepEqual(child.iterations.map((i) => [i.round, i.code]), [[1, 'code-v1'], [2, 'code-v2'], [3, 'code-v3']]);
  const label = '编码版本第 3 轮 · 本次审查第 2/2 轮';
  assert.match(report(child, ['requirements', 'design', 'code', 'review'],
    { requirements: '需求', design: '设计', code: '编码', review: '审核' }, ''), /本次审查第 2\/2 轮/);
  assert.equal(viewState.presetReviewLabel?.(child), label);
  assert.equal(viewState.presetReviewLabel?.(parent), null);
  const childSha = await f.sha(child.id);
  f.modelReply(() => approval);
  const grandchild = await f.run({ resumeId: child.id, rerunNode: 'review' });
  assert.equal(grandchild.status, 'completed');
  assert.equal(grandchild.reviewStartRound, 3);
  assert.deepEqual(f.calls.map((r) => [r.nodeId, r.round, r.reviewRound]), [['review', 3, 1]]);
  f.modelReply((d) => d.nodeId === 'review' ? approval : 'new-' + d.round);
  const replaced = await f.run({ resumeId: grandchild.id, rerunNode: 'code' });
  assert.equal(replaced.status, 'completed');
  assert.equal(replaced.round, 1);
  assert.equal(replaced.reviewStartRound, undefined);
  assert.deepEqual(replaced.iterations.map((i) => [i.round, i.code]), [[1, 'new-1']]);
  assert.deepEqual(f.calls.map((r) => r.nodeId), ['code', 'review']);
  assert.equal(await f.sha(parent.id), original);
  assert.equal(await f.sha(child.id), childSha);
});

test('HTTP 内置审查重跑恢复不刷新预算：下次拒绝达到两轮上限，拒绝继续恢复', async (t) => {
  const f = await fixture(t);
  const parent = await f.run();
  let reviews = 0;
  f.modelReply((d) => d.nodeId === 'review'
    ? (++reviews === 1 ? rejection('子运行首拒') : null)
    : d.nodeId + '-v' + d.round);
  const interrupted = await f.run({ resumeId: parent.id, rerunNode: 'review' });
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.retryable, true);
  assert.equal(interrupted.reviewStartRound, 2);
  assert.equal(interrupted.round, 3);
  assert.equal(interrupted.outputs.code, 'code-v3');
  f.modelReply(() => rejection('子运行第二次拒绝'));
  const exhausted = await f.run({ resume: true, resumeId: interrupted.id });
  assert.equal(exhausted.id, interrupted.id);
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.retryable, false);
  assert.equal(exhausted.round, 3);
  assert.deepEqual(f.calls.map((r) => [r.nodeId, r.round, r.reviewRound]), [['review', 3, 2]]);
  assert.match((await f.run({ resume: true, resumeId: exhausted.id }, 400)).error, /上限/);
  t.diagnostic(JSON.stringify({ interrupted: interrupted.status, exhausted: exhausted.status, calls: f.calls, error: exhausted.error }));
});

test('HTTP 内置演示审查分叉仍演示本次首轮拒绝，工件版本不重标', async (t) => {
  const f = await fixture(t);
  const workflow = { ...config, forceRevisionDemo: true };
  const parent = await f.run({ demo: true, workflow });
  assert.equal(parent.status, 'completed');
  const child = await f.run({ demo: true, workflow, rerunNode: 'review', resumeId: parent.id });
  assert.equal(child.status, 'completed', child.error);
  assert.equal(child.reviewStartRound, 2);
  assert.equal(child.round, 3);
  const branches = child.events.filter((e) => e.type === 'branch');
  assert.deepEqual(branches.map((e) => [e.round, e.reviewRound, e.approved]), [[2, 1, false], [3, 2, true]]);
  assert.equal(f.calls.length, 0);
});
