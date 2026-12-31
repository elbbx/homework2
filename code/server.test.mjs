import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request as httpRequest } from 'node:http';
import { customTemplate } from './custom-config.mjs';
import { once } from 'node:events';
import { createWorkflowServer } from './server-app.mjs';

const simple = {
  parallelPlanning: false,
  reviewEnabled: false,
  maxRounds: 1,
  forceRevisionDemo: false,
  agentPrompts: {},
};
async function fixture(t, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'homework2-tests-'));
  const storage = pathToFileURL(folder + '/');
  const servers = [];
  async function start(extra = {}) {
    const server = await createWorkflowServer({ storage, env: {}, demoDelay: 2, ...options, ...extra });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, url: `http://127.0.0.1:${server.address().port}` };
  }
  t.after(async () => {
    for (const server of servers) if (server.listening) await new Promise((r) => server.close(r));
    const rel = relative(resolve(tmpdir()), resolve(folder));
    assert.ok(!rel.startsWith('..') && rel.startsWith('homework2-tests-'));
    await rm(folder, { recursive: true, force: true });
  });
  return { folder, storage, start };
}
async function request(url, path, data) {
  return fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}
async function events(response) {
  assert.equal(response.status, 200);
  return (await response.text()).trim().split('\n').filter(Boolean).map(JSON.parse);
}

test('HTTP: 三个节点使用独立的临时密钥或服务端密钥，历史不含密钥', async (t) => {
  const calls = [];
  const { start } = await fixture(t, {
    env: { GEMINI_API_KEY: 'private-3' },
    modelCall: async (a, input, o) => {
      calls.push([o.provider, o.key]);
      return 'ok';
    },
  });
  const { url } = await start();
  const graph = customTemplate();
  graph.nodes[1].provider = 'anthropic';
  graph.nodes[2].provider = 'gemini';
  const trace = await events(
    await request(url, '/api/run', {
      task: '测试',
      workflow: graph,
      provider: 'openai',
      key: 'private-1',
      providerKeys: { anthropic: 'private-2' },
    })
  );
  assert.equal(trace.at(-1).type, 'completed');
  assert.deepEqual(calls, [
    ['openai', 'private-1'],
    ['anthropic', 'private-2'],
    ['gemini', 'private-3'],
  ]);
  assert.ok(!JSON.stringify(trace).includes('private-'));
  assert.ok(!(await (await fetch(url + '/api/history')).text()).includes('private-'));
});
test('HTTP: 两家服务商均跑通高级离线编排并保存配置、日志和历史', async (t) => {
  const { start } = await fixture(t);
  const { url } = await start();
  const config = await (await fetch(url + '/api/config')).json();
  assert.equal(config.workflow.parallelPlanning, true);
  assert.ok(config.providers.deepseek);
  const view = await fetch(url + '/code/view-state.mjs');
  assert.equal(view.status, 200);
  assert.match(view.headers.get('content-type'), /javascript/);
  assert.equal(config.customWorkflow, true);
  assert.equal((await fetch(url + '/code/custom-config.mjs')).status, 200);
  const custom = {
    kind: 'custom',
    nodes: [
      {
        id: 'analyze',
        name: '分析',
        role: '分析Agent',
        prompt: '分析输入',
        type: 'agent',
        dependsOn: [],
      },
      {
        id: 'document',
        name: '文档',
        role: '文档Agent',
        prompt: '输出说明',
        type: 'agent',
        dependsOn: ['analyze'],
      },
    ],
  };
  const customTrace = await events(
    await request(url, '/api/run', { task: '自定义流程', demo: true, workflow: custom })
  );
  assert.equal(customTrace.at(-1).state.status, 'completed');
  assert.ok(customTrace.at(-1).state.outputs.document);
  assert.equal(customTrace.at(-1).state.config.kind, 'custom');
  for (const provider of ['qwen', 'deepseek']) {
    const trace = await events(
      await request(url, '/api/run', {
        provider,
        task: '完整演示',
        demo: true,
        workflow: { ...config.workflow, forceRevisionDemo: true, maxRounds: 2 },
      })
    );
    const state = trace.at(-1).state;
    assert.equal(state.status, 'completed');
    assert.equal(state.provider, provider);
    assert.ok(state.outputs.testplan);
    assert.ok(state.outputs.review);
    assert.ok(trace.some((e) => e.type === 'loop'));
    assert.ok(trace.some((e) => e.type === 'branch'));
    assert.ok(state.events.length);
    const history = await (await fetch(url + '/api/history')).json();
    assert.equal(history[0].id, state.id);
    assert.equal(history[0].status, 'completed');
    assert.equal(history[0].config.reviewEnabled, true);
  }
});
test('HTTP: 节点完成即落盘，重启识别中断并跳过已完成需求节点', async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  let entered;
  const waiting = new Promise((r) => (entered = r));
  const f = await fixture(t, {
    env: { DASHSCOPE_API_KEY: 'private-key-for-test' },
    modelCall: async (agent) => {
      if (agent.id === 'design') {
        entered();
        await gate;
        throw Error('模拟中断');
      }
      return '已完成的需求';
    },
  });
  const first = await f.start();
  const pending = request(first.url, '/api/run', { task: '恢复测试', workflow: simple });
  await waiting;
  const [entry] = JSON.parse(await readFile(join(f.folder, 'history-index.json'), 'utf8'));
  const runFile = join(f.folder, 'runs', entry.id + '.json');
  const stored = [JSON.parse(await readFile(runFile, 'utf8'))];
  assert.equal(stored[0].outputs.requirements, '已完成的需求');
  assert.equal(stored[0].status, 'running');
  assert.ok(!JSON.stringify(stored).includes('private-key-for-test'));
  await request(first.url, '/api/cancel', {});
  release();
  await events(await pending);
  await new Promise((r) => first.server.close(r));
  // Restore the actual in-flight checkpoint, as if the process exited abruptly.
  await writeFile(runFile, JSON.stringify(stored[0]));
  const called = [];
  const second = await f.start({
    modelCall: async (agent) => {
      called.push(agent.id);
      return '恢复后的产物';
    },
  });
  const list = await (await fetch(second.url + '/api/history')).json();
  assert.equal(list[0].status, 'interrupted');
  const trace = await events(
    await request(second.url, '/api/run', {
      task: '恢复测试',
      workflow: simple,
      resume: true,
      resumeId: list[0].id,
    })
  );
  assert.equal(trace.at(-1).state.status, 'completed');
  assert.deepEqual(called, ['design', 'code']);
});
test('HTTP: 无效编排、跨站和并发请求均被拒绝', async (t) => {
  const { start } = await fixture(t, { demoDelay: 30 });
  const { url } = await start();
  assert.equal(
    (await request(url, '/api/run', { task: 'test', demo: true, workflow: { maxRounds: 99 } })).status,
    400
  );
  assert.equal(
    (await fetch(url + '/api/history', { headers: { Origin: 'https://example.com' } })).status,
    403
  );
  const first = await request(url, '/api/run', { task: 'test', demo: true, workflow: simple });
  assert.equal((await request(url, '/api/run', { task: 'other', demo: true })).status, 409);
  await events(first);
});
test('HTTP: 分块 UTF-8 请求不损坏中文，非法编码必须拒绝', async (t) => {
  const { url } = await (await fixture(t)).start();
  const send = async (data) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        url + '/api/run',
        {
          method: 'POST',
          headers: { 'Content-Length': data.length, 'Content-Type': 'application/json' },
        },
        (res) => {
          let out = '';
          res.setEncoding('utf8');
          res.on('data', (s) => (out += s));
          res.on('end', () =>
            resolve({ code: res.statusCode, body: JSON.parse(out.trim().split('\n').at(-1)) })
          );
        }
      );
      req.on('error', reject);
      const index = data.indexOf(Buffer.from('测')) + 1;
      req.write(data.subarray(0, index));
      setTimeout(() => req.end(data.subarray(index)), 20);
    });
  const task = '测试中文🚀';
  const data = Buffer.from(JSON.stringify({ task, demo: true, workflow: simple }));
  const r = await send(data);
  assert.equal(r.body.state.task, task);
  data[data.indexOf(Buffer.from('试'))] = 255;
  assert.equal((await send(data)).code, 400);
});
test('HTTP: 未知恢复 ID 和达到审查上限的运行都不能恢复', async (t) => {
  const { url } = await (await fixture(t)).start();
  const input = { task: '相同需求', demo: true, workflow: { forceRevisionDemo: true, maxRounds: 1 } };
  const s = (await events(await request(url, '/api/run', input))).at(-1).state;
  for (const resumeId of ['deleted', undefined, s.id]) {
    const r = await request(url, '/api/run', { ...input, resume: true, resumeId });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, resumeId === s.id ? /上限/ : /记录/);
  }
});
test('HTTP: 按节点选模型、隔离密钥、按需加载记录，单独重跑保留原记录', async (t) => {
  const calls = [];
  const f = await fixture(t, {
    env: { DEEPSEEK_API_KEY: 'from-env' },
    modelCall: async (a, input, o) => {
      calls.push([a.id, o.provider, o.model, o.key, Object.keys(JSON.parse(input).upstream)]);
      o.emit({ type: 'usage', agent: a.id, usage: { total_tokens: 10 } });
      if (a.id === 'design') o.emit({ type: 'continuation', agent: a.id, attempt: 1 });
      return a.id + ' #' + calls.length;
    },
  });
  const { url } = await f.start();
  const graph = customTemplate();
  Object.assign(graph.nodes[1], { provider: 'deepseek', model: 'alt' });
  graph.nodes[2].context = 'direct';
  const input = { task: '联调', workflow: graph, key: 'inline-test', provider: 'qwen', model: 'primary' };
  const trace = await events(await request(url, '/api/run', input)),
    first = trace.at(-1).state;
  assert.equal(first.status, 'completed');
  assert.deepEqual(calls, [
    ['requirements', 'qwen', 'primary', 'inline-test', []],
    ['design', 'deepseek', 'alt', 'from-env', ['requirements']],
    ['code', 'qwen', 'primary', 'inline-test', ['design']],
  ]);
  assert.ok(
    !JSON.stringify(trace).includes('inline-test') && !JSON.stringify(trace).includes('from-env')
  );
  assert.equal(trace.filter((e) => e.state).length, 2);
  assert.ok(first.events.some((e) => e.type === 'continuation'));
  assert.deepEqual(first.executionModels.design, { provider: 'deepseek', model: 'alt' });
  const summaries = await (await fetch(url + '/api/history?summary=1')).json();
  assert.equal(summaries[0].outputs, undefined);
  const second = (
    await events(await request(url, '/api/run', { ...input, resumeId: first.id, rerunNode: 'design' }))
  ).at(-1).state;
  assert.notEqual(second.id, first.id);
  assert.equal(second.parentId, first.id);
  assert.deepEqual(
    calls.slice(3).map((r) => r[0]),
    ['design', 'code']
  );
  assert.equal(second.outputs.requirements, first.outputs.requirements);
  assert.equal(second.usage.requirements, undefined);
  assert.deepEqual(await (await fetch(url + '/api/history/' + first.id)).json(), first);
  assert.equal((await fetch(url + '/api/history/no-such-record')).status, 404);
});
test('HTTP: 内置节点重跑仅重算依赖它的部分', async (t) => {
  const { url } = await (await fixture(t)).start();
  const input = { task: '重跑', demo: true, workflow: {} };
  const first = (await events(await request(url, '/api/run', input))).at(-1).state;
  const rerun = await events(
    await request(url, '/api/run', { ...input, rerunNode: 'testplan', resumeId: first.id })
  );
  assert.deepEqual(
    rerun.filter((e) => e.type === 'start').map((e) => e.agent),
    ['testplan', 'code', 'review']
  );
  assert.equal(rerun.at(-1).state.status, 'completed');
});
test('旧历史迁移保留源文件，后续只写独立检查点', async (t) => {
  const f = await fixture(t);
  const legacy = JSON.stringify([
    { id: 'old', createdAt: '2026-01-01', task: '旧任务', status: 'running', outputs: {} },
  ]);
  await writeFile(join(f.folder, 'history.json'), legacy);
  const { url } = await f.start();
  assert.equal((await (await fetch(url + '/api/history/old')).json()).status, 'interrupted');
  await events(await request(url, '/api/run', { task: '新运行', demo: true }));
  assert.equal(await readFile(join(f.folder, 'history.json'), 'utf8'), legacy);
  const index = JSON.parse(await readFile(join(f.folder, 'history-index.json'), 'utf8'));
  assert.equal(index.length, 2);
  assert.equal(index[1].id, 'old');
});
