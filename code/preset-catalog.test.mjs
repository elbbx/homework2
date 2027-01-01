import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWorkflowServer } from './server-app.mjs';
import { DEFAULT_PRESET_ID, PRESET_CATALOG, createPresetConfig, matchPreset } from './preset-catalog.mjs';
import { dualReviewTemplate } from './custom-config.mjs';
import { defaultWorkflowConfig, validateWorkflowConfig } from './workflow-config.mjs';

const layouts = {
  standard: { first: [['requirements'], ['design', 'testplan'], ['code'], ['review']], repeat: [['code'], ['review']], target: 'code' },
  quick: { first: [['requirements'], ['design'], ['code']], repeat: [], target: 'code' },
  assured: { first: [['requirements'], ['design', 'testplan'], ['code'], ['features', 'quality']], repeat: [['code'], ['features', 'quality']], target: 'code' },
  plan: { first: [['requirements'], ['design'], ['plan_review']], repeat: [['design'], ['plan_review']], target: 'design' },
  repair: { first: [['scope'], ['diagnosis', 'regression_plan'], ['code'], ['verification']], repeat: [['code'], ['verification']], target: 'code' },
};
const approved = JSON.stringify({ approved: true, issues: [] });
const denied = (id) => JSON.stringify({ approved: false, issues: ['A01：' + id + ' 的可验证反例'] });
const fixtureText = '可核对的业务约束和源码示例；保留原接口；不得声称运行过生成的程序。';

test('五种生产预设是现有合法DAG、独立副本、元数据不进入配置；旧模板定义不变', () => {
  assert.equal(DEFAULT_PRESET_ID, 'standard');
  const production = PRESET_CATALOG.filter((p) => p.group === 'production');
  assert.deepEqual(production.map((p) => p.id), Object.keys(layouts));
  for (const meta of production) {
    const conf = createPresetConfig(meta.id);
    assert.deepEqual(conf, validateWorkflowConfig(conf));
    assert.deepEqual(Object.keys(conf).sort(), ['forceRevisionDemo', 'kind', 'nodes']);
    assert.equal(conf.forceRevisionDemo, false);
    assert.equal(conf.kind, 'custom');
    assert.equal(matchPreset(conf).id, meta.id);
    assert.equal(meta.deliverable, layouts[meta.id].target);
    assert.equal(conf.nodes.length, meta.nodeCount);
    assert.equal(meta.firstCalls, layouts[meta.id].first.flat().length);
    assert.equal(meta.maxCalls, meta.firstCalls + layouts[meta.id].repeat.flat().length);
    assert.equal(new Set(conf.nodes.map((n) => n.prompt)).size, conf.nodes.length);
    assert.ok(conf.nodes.every((n) => !n.provider && !n.model));
    assert.ok(conf.nodes.filter((n) => n.type === 'review').every((n) => n.maxRounds === 2 && n.retryTarget === meta.deliverable));
    const byID = new Map(conf.nodes.map(n => [n.id,n]));
    const ordinaryFinal = conf.nodes.filter(n => n.type === 'agent' &&
      !conf.nodes.some(other => other.type === 'agent' && other.dependsOn.includes(n.id)));
    assert.deepEqual(ordinaryFinal.map(n => n.id), [meta.deliverable]);
    assert.equal(byID.get(meta.deliverable).type, 'agent');
    conf.nodes[0].prompt = '用户自己修改';
    assert.equal(matchPreset(conf), null);
    assert.notEqual(createPresetConfig(meta.id).nodes[0].prompt, conf.nodes[0].prompt);
  }
  assert.deepEqual(createPresetConfig('legacy-enhanced'), validateWorkflowConfig({}));
  assert.deepEqual(createPresetConfig('legacy-sequential'), validateWorkflowConfig({
    parallelPlanning: false, reviewEnabled: false, maxRounds: 1, forceRevisionDemo: false, agentPrompts: {},
  }));
  assert.deepEqual(createPresetConfig('legacy-dual'), validateWorkflowConfig(dualReviewTemplate()));
  assert.equal(createPresetConfig('legacy-dual').forceRevisionDemo, true);
});

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'hw2-preset-catalog-'));
  let calls = [], groups = new Map(), graph, scenario, layout;
  // The actual backend callModel constructs chat/completions requests; only
  // the unavailable external model provider is replaced by a deterministic local endpoint.
  const endpoint = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    const input = JSON.parse(payload.messages.at(-1).content);
    const call = { path: req.url, model: payload.model, system: payload.messages[0].content, input };
    calls.push(call);
    const batch = [...layout.first, ...layout.repeat].find((g) => g.length > 1 && g.includes(input.nodeId));
    if (batch) {
      const key = batch.join('/') + '#' + input.round;
      if (!groups.has(key)) groups.set(key, { entered: new Set(), waiting: new Set(), overlapped: false, gate: Promise.withResolvers() });
      const group = groups.get(key);
      group.entered.add(input.nodeId);
      group.waiting.add(input.nodeId);
      if (group.waiting.size === batch.length) {
        group.overlapped = true;
        group.gate.resolve();
      }
      let timer;
      await Promise.race([group.gate.promise, new Promise((resolve) => { timer = setTimeout(resolve, 2500); })]);
      clearTimeout(timer);
      group.waiting.delete(input.nodeId);
    }
    const node = graph.nodes.find((n) => n.id === input.nodeId);
    const content = node.type === 'review'
      ? (scenario === 'always' || (scenario === 'once' && input.round === 1) ? denied(node.id) : approved)
      : node.id + '-v' + input.round;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const server = await createWorkflowServer({
    storage: pathToFileURL(folder + '/'), demoDelay: 1,
    env: { OLLAMA_BASE_URL: 'http://127.0.0.1:' + endpoint.address().port + '/v1' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    for (const s of [server, endpoint]) {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    }
    await rm(folder, { recursive: true, force: true });
  });
  const post = async (body, expectedStatus = 200) => {
    const res = await fetch(url + '/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, expectedStatus, await res.clone().text());
    if (expectedStatus !== 200) return res.json();
    const events = (await res.text()).trim().split('\n').map(JSON.parse);
    return { events, state: events.at(-1).state };
  };
  const run = async (id, mode, extra = {}) => {
    graph = createPresetConfig(id);
    layout = layouts[id];
    scenario = mode;
    calls = [];
    groups = new Map();
    const body = { task: fixtureText, provider: 'ollama', model: 'preset-fixture', workflow: graph, ...extra };
    const result = await post(body);
    return { ...result, body, calls: [...calls], groups: [...groups.entries()].map(([key, g]) => [key, g.overlapped]) };
  };
  return { url, run, post };
}

const getUpstream = (graph, id) => {
  const node = graph.nodes.find((n) => n.id === id);
  const ancestors = (n, seen = new Set()) => {
    for (const p of n.dependsOn) if (!seen.has(p)) {
      seen.add(p);
      ancestors(graph.nodes.find((x) => x.id === p), seen);
    }
    return seen;
  };
  return [...(node.context === 'direct' ? node.dependsOn : ancestors(node))].sort();
};

function assertBatches(result, batches) {
  let offset = 0;
  for (const batch of batches) {
    assert.deepEqual(result.calls.slice(offset, offset + batch.length).map((r) => r.input.nodeId).sort(), [...batch].sort());
    offset += batch.length;
  }
  assert.equal(result.calls.length, offset);
  const expectedGroups = batches.filter((b) => b.length > 1).length;
  assert.equal(result.groups.length, expectedGroups);
  assert.ok(result.groups.every(([, overlap]) => overlap), '每组并行请求必须真实同时在途');
}

function assertInputs(result) {
  const graph = result.body.workflow;
  for (const request of result.calls) {
    const d = request.input, n = graph.nodes.find((n) => n.id === d.nodeId);
    assert.equal(request.path, '/v1/chat/completions');
    assert.equal(request.model, 'preset-fixture');
    assert.ok(request.system.includes(n.role));
    assert.ok(request.system.includes(n.prompt));
    assert.deepEqual(Object.keys(d.upstream).sort(), getUpstream(graph, d.nodeId));
    assert.equal(d.task, fixtureText);
    assert.equal(d.config, undefined); // executor config/other prompts do not go to provider
    for (const id of Object.keys(d.upstream)) {
      const source = graph.nodes.find((n) => n.id === id);
      if (source.type === 'agent') assert.match(d.upstream[id], new RegExp('^' + id + '-v[12]$'));
    }
  }
}

for (const [id, layout] of Object.entries(layouts)) {
  test('HTTP实际预设请求图、上下文、角色、有限返工：' + id, { timeout: 30000 }, async (t) => {
    const f = await fixture(t);
    const configResponse = await (await fetch(f.url + '/api/config')).json();
    assert.deepEqual(configResponse.workflow, defaultWorkflowConfig); // old API default unchanged
    assert.equal((await fetch(f.url + '/code/preset-catalog.mjs')).status, 200);
    assert.equal((await fetch(f.url + '/code/workflow-config.mjs')).status, 200);
    const first = await f.run(id, 'approve');
    const expected = PRESET_CATALOG.find((p) => p.id === id);
    assert.equal(first.state.status, 'completed', first.state.error);
    assert.equal(first.calls.length, expected.firstCalls);
    assertBatches(first, layout.first);
    assertInputs(first);
    assert.deepEqual(first.state.config, first.body.workflow);
    assert.equal(first.state.outputs[layout.target], layout.target + '-v1');
    if (!layout.repeat.length) {
      assert.equal(first.state.events.some(e => e.type === 'branch'), false);
      t.diagnostic(JSON.stringify({ id, first: first.calls.map(r => r.input.nodeId), review: false, status: first.state.status }));
      return;
    }

    const second = await f.run(id, 'once');
    assert.equal(second.state.status, 'completed', second.state.error);
    assert.equal(second.calls.length, expected.maxCalls);
    assertBatches(second, [...layout.first, ...layout.repeat]);
    assertInputs(second);
    const revised = second.calls.find((r) => r.input.nodeId === layout.target && r.input.round === 2);
    assert.equal(revised.input.previousOutput, layout.target + '-v1');
    const reviewIds = layout.repeat.at(-1).slice().sort();
    assert.deepEqual(Object.keys(revised.input.feedback).sort(), reviewIds);
    assert.ok(reviewIds.every(r => revised.input.feedback[r].issues[0].includes(r)));
    assert.equal(second.state.outputs[layout.target], layout.target + '-v2');
    for (const r of second.calls.filter((r) => reviewIds.includes(r.input.nodeId) && r.input.round === 2))
      assert.equal(r.input.upstream[layout.target], layout.target + '-v2');

    const exhausted = await f.run(id, 'always');
    assert.equal(exhausted.calls.length, expected.maxCalls);
    assert.equal(exhausted.state.status, 'failed');
    assert.equal(exhausted.state.retryable, false);
    assert.match(exhausted.state.error, /审查上限/);
    assertBatches(exhausted, [...layout.first, ...layout.repeat]);
    const deniedResume = await f.post({ ...exhausted.body, resume: true, resumeId: exhausted.state.id }, 400);
    assert.match(deniedResume.error, /上限/);
    const saved = await (await fetch(f.url + '/api/history/' + second.state.id)).json();
    assert.deepEqual(saved, second.state);
    t.diagnostic(JSON.stringify({ id, first: first.calls.map(r => r.input.nodeId),
      rejectedThenApproved: second.calls.map(r => [r.input.nodeId, r.input.round]),
      feedbackIds: Object.keys(revised.input.feedback), exhausted: exhausted.state.status,
      actualParallel: second.groups, counts: [first.calls.length, second.calls.length, exhausted.calls.length] }));
  });
}
