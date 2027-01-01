import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWorkflowServer } from './server-app.mjs';
import { customTemplate } from './custom-config.mjs';

const simple = { parallelPlanning: false, reviewEnabled: false, maxRounds: 1 };
const task = '测试订单工作流';
const accept = JSON.stringify({ approved: true, issues: [] });
const veto = JSON.stringify({ approved: false, issues: ['补充库存检查'] });

// Public workbench HTTP entry and persisted history; provider calls are synthetic, never remote.
async function bench(t) {
  const folder = await mkdtemp(join(tmpdir(), 'hw2-history-models-'));
  const storage = pathToFileURL(folder + '/');
  let server, url;
  const calls = [];
  async function stop() {
    if (server?.listening) await new Promise((r) => server.close(r));
  }
  t.after(async () => { await stop(); await rm(folder, { recursive: true, force: true }); });
  return {
    calls,
    async start(env, reply = (a) => a.nodeType === 'review' ? accept : a.id + ' result') {
      await stop();
      calls.length = 0;
      server = await createWorkflowServer({
        storage, env, demoDelay: 0,
        modelCall: async (a, input, options) => {
          calls.push([a.id, options.provider, options.model]);
          return reply(a, JSON.parse(input), options);
        },
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      url = 'http://127.0.0.1:' + server.address().port;
    },
    async run(body) {
      const res = await fetch(url + '/api/run', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task, ...body }) });
      const text = await res.text();
      if (!res.ok) return { status: res.status, error: JSON.parse(text).error };
      const events = text.trim().split('\n').map(JSON.parse);
      return { status: res.status, events, state: events.at(-1).state };
    },
    async get(id) { return (await fetch(url + '/api/history/' + id)).json(); },
    async legacy(id, edit) {
      await stop();
      const file = join(folder, 'runs', id + '.json');
      const state = JSON.parse(await readFile(file, 'utf8'));
      edit(state);
      await writeFile(file, JSON.stringify(state));
    },
  };
}
function ok(r, status = 'completed') {
  assert.equal(r.status, 200, r.error);
  assert.equal(r.state?.status, status, JSON.stringify(r.events?.at(-1)));
  return r.state;
}
function bad(r, error) {
  assert.equal(r.status, 400);
  assert.match(r.error, error);
}

test('HTTP：模型预设及全局服务商切换后，局部重跑用原节点快照，新建运行用新默认', async (t) => {
  const b = await bench(t);
  const graph = customTemplate();
  graph.nodes[1].provider = 'deepseek';
  graph.nodes[2].model = 'explicit-code';
  const oldEnv = { LLM_PROVIDER: 'qwen', QWEN_MODEL: 'primary-old', DEEPSEEK_MODEL: 'deepseek-chat',
    DASHSCOPE_API_KEY: 'synthetic-qwen', DEEPSEEK_API_KEY: 'synthetic-deepseek' };
  await b.start(oldEnv);
  const src = ok(await b.run({ workflow: graph }));
  const env = { ...oldEnv, LLM_PROVIDER: 'anthropic', QWEN_MODEL: 'primary-new',
    DEEPSEEK_MODEL: 'deepseek-flash', ANTHROPIC_MODEL: 'new-default', ANTHROPIC_API_KEY: 'synthetic-claude' };
  await b.start(env);
  for (const header of [{ provider: src.provider, model: src.model }, {}]) {
    b.calls.length = 0;
    const child = ok(await b.run({ ...header, workflow: src.config, rerunNode: 'design', resumeId: src.id }));
    assert.deepEqual(b.calls, [['design', 'deepseek', 'deepseek-chat'], ['code', 'qwen', 'explicit-code']]);
    assert.deepEqual(child.executionModels, src.executionModels);
    assert.deepEqual([child.provider, child.model, child.parentId], ['qwen', 'primary-old', src.id]);
    assert.notEqual(child.id, src.id);
    assert.equal(child.outputs.requirements, src.outputs.requirements);
    assert.deepEqual(await b.get(src.id), src);
  }
  b.calls.length = 0;
  const fresh = ok(await b.run({ workflow: graph }));
  assert.equal(fresh.model, 'new-default');
  assert.deepEqual(b.calls, [['requirements', 'anthropic', 'new-default'],
    ['design', 'deepseek', 'deepseek-flash'], ['code', 'anthropic', 'explicit-code']]);
});

test('HTTP：恢复先检查待执行节点；已完成的服务商无密钥也可恢复，不能借用其他平台密钥', async (t) => {
  const b = await bench(t);
  const graph = customTemplate();
  graph.nodes[1].provider = 'deepseek';
  graph.nodes[2].provider = 'anthropic';
  await b.start({ DASHSCOPE_API_KEY: 'test-q', DEEPSEEK_API_KEY: 'test-d', ANTHROPIC_API_KEY: 'test-a' },
    (a) => { if (a.id === 'design') throw Error('合成的临时失败'); return a.id + ' result'; });
  const src = ok(await b.run({ workflow: graph }), 'failed');
  await b.start({});
  const payload = { resume: true, resumeId: src.id, provider: src.provider, model: src.model, workflow: src.config };
  bad(await b.run({ ...payload, key: 'test-q', providerKeys: { deepseek: 'test-d' } }), /ANTHROPIC_API_KEY/);
  assert.deepEqual(b.calls, []); // no earlier model call billed before the missing pending key was reported
  assert.deepEqual(await b.get(src.id), src);
  const good = ok(await b.run({ ...payload, providerKeys: { deepseek: 'test-d', anthropic: 'test-a' } }));
  assert.equal(src.id, good.id);
  assert.equal(good.outputs.requirements, src.outputs.requirements);
  assert.deepEqual(b.calls, [['design', 'deepseek', src.executionModels.design.model],
    ['code', 'anthropic', src.executionModels.code.model]]);
  assert.ok(!JSON.stringify(good).includes('test-d'));
});

test('HTTP：恢复审查不预索已完成编码节点密钥；实际拒绝返工才校验并可再次恢复', async (t) => {
  const b = await bench(t);
  const workflow = customTemplate();
  workflow.nodes = [workflow.nodes[0], {
    ...workflow.nodes[1], provider: 'deepseek', type: 'review', retryTarget: 'requirements', maxRounds: 3,
  }];
  await b.start({ DASHSCOPE_API_KEY: 'test-q', DEEPSEEK_API_KEY: 'test-d' },
    (a) => { if (a.nodeType === 'review') throw Error('审查临时中断'); return a.id; });
  const src = ok(await b.run({ workflow }), 'failed');
  await b.start({ DEEPSEEK_API_KEY: 'test-d' }, () => veto);
  const resumed = ok(await b.run({ resume: true, resumeId: src.id }), 'failed');
  assert.deepEqual(b.calls.map(([id]) => id), ['design']);
  assert.match(resumed.error, /DASHSCOPE_API_KEY/);
  assert.equal(resumed.retryable, true);
  await b.start({ DASHSCOPE_API_KEY: 'test-q', DEEPSEEK_API_KEY: 'test-d' });
  ok(await b.run({ resume: true, resumeId: src.id }));
  assert.deepEqual(b.calls.map(([id]) => id), ['requirements', 'design']);
});

test('HTTP：内置编排省略选项时继承历史；显式改平台、模型或编排不会悄悄调度', async (t) => {
  const b = await bench(t);
  await b.start({ DEEPSEEK_API_KEY: 'test-d', LLM_PROVIDER: 'deepseek', DEEPSEEK_MODEL: 'historical' });
  const src = ok(await b.run({ workflow: simple }));
  await b.start({ DEEPSEEK_API_KEY: 'test-d', LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'test-o' });
  const base = { resumeId: src.id, rerunNode: 'code' };
  for (const override of [{ model: 'changed' }, { provider: 'openai' }, { workflow: { ...simple, maxRounds: 2 } }])
    bad(await b.run({ ...base, ...override }), /原记录|原配置|编排/);
  assert.deepEqual(b.calls, []);
  const child = ok(await b.run(base));
  assert.deepEqual(b.calls, [['code', 'deepseek', 'historical']]);
  assert.deepEqual([child.provider, child.model, child.executionModels], ['deepseek', 'historical', {}]);
});

test('HTTP：无节点快照的旧记录可从明确配置恢复；不把今日默认伪造为旧执行模型', async (t) => {
  const b = await bench(t);
  const graph = customTemplate();
  graph.nodes[0].provider = 'deepseek'; // cross-provider implicit model becomes unknowable without a snapshot
  Object.assign(graph.nodes[1], { provider: 'anthropic', model: 'pinned' });
  await b.start({ DASHSCOPE_API_KEY: 'test-q', DEEPSEEK_API_KEY: 'test-d', ANTHROPIC_API_KEY: 'test-a' });
  const src = ok(await b.run({ workflow: graph, model: 'primary' }));
  await b.legacy(src.id, (s) => { delete s.executionModels; });
  await b.start({ DASHSCOPE_API_KEY: 'test-q', ANTHROPIC_API_KEY: 'test-a', DEEPSEEK_MODEL: 'changed' });
  const child = ok(await b.run({ resumeId: src.id, rerunNode: 'design', provider: 'qwen', model: 'primary' }));
  assert.equal(child.executionModels.requirements, undefined);
  assert.deepEqual(b.calls, [['design', 'anthropic', 'pinned'], ['code', 'qwen', 'primary']]);
  b.calls.length = 0;
  bad(await b.run({ resumeId: child.id, rerunNode: 'requirements', providerKeys: { deepseek: 'test-d' } }),
    /旧记录|历史.*模型/);
  assert.deepEqual(b.calls, []);
});

test('HTTP：仅差完成标记的内置检查点不需要凭据，也不重复生成', async (t) => {
  const b = await bench(t);
  await b.start({ DASHSCOPE_API_KEY: 'test-q' });
  const src = ok(await b.run({ workflow: simple }));
  await b.legacy(src.id, (s) => { s.status = 'running'; delete s.completedAt; });
  await b.start({});
  const result = ok(await b.run({ resume: true, resumeId: src.id }));
  assert.deepEqual(b.calls, []);
  assert.deepEqual(result.outputs, src.outputs);
});

test('HTTP：全局服务商已变更时，裸密钥不能误发给历史平台；带平台标识的密钥可用', async (t) => {
  const b = await bench(t);
  await b.start({ DASHSCOPE_API_KEY: 'old-configured' });
  const src = ok(await b.run({ workflow: simple }));
  await b.start({ LLM_PROVIDER: 'deepseek' }, (a, _input, opts) => {
    assert.equal(opts.key, 'test-for-qwen');
    return a.id;
  });
  const base = { rerunNode: 'code', resumeId: src.id };
  bad(await b.run({ ...base, key: 'test-for-deepseek' }), /密钥|API Key|DASHSCOPE_API_KEY/);
  assert.deepEqual(b.calls, []);
  ok(await b.run({ ...base, key: 'test-for-deepseek', providerKeys: { qwen: 'test-for-qwen' } }));
  assert.deepEqual(b.calls, [['code', 'qwen', src.model]]);
});
