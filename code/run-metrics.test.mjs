import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkflowServer } from './server-app.mjs';
import { dualReviewTemplate } from './custom-config.mjs';
import { report } from './artifacts.mjs';
import { requestStats, executionPreview, reportedTokens, metricLines, chooseVersionPair } from './run-metrics.mjs';
import { forkFromNode } from './rerun.mjs';

const simple = { parallelPlanning: false, reviewEnabled: false, maxRounds: 1 };
const task = '实际计量受控验收';
const approve = JSON.stringify({ approved: true, issues: [] });
const reject = JSON.stringify({ approved: false, issues: ['边界输入不足'] });
const response = (text, usage, finish_reason = 'stop') => ({
  choices: [{ message: { content: text }, finish_reason }], ...(usage === undefined ? {} : { usage }),
});
const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

async function fixture(t, handler) {
  const folder = await mkdtemp(join(tmpdir(), 'homework2-meter-'));
  const storage = pathToFileURL(folder + '/');
  const seen = [];
  const provider = http.createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const payload = JSON.parse(Buffer.concat(buffers).toString());
    const ctx = JSON.parse(payload.messages[1].content);
    const item = { node: ctx.nodeId, round: ctx.round, model: payload.model, time: Date.now() };
    seen.push(item);
    const n = seen.filter((row) => row.node === item.node).length;
    await handler({ item, n, req, res, payload, ctx, seen,
      reply(data, status = 200) {
        if (res.destroyed) return;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      } });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const env = { OLLAMA_BASE_URL: 'http://127.0.0.1:' + provider.address().port + '/v1', OLLAMA_MODEL: 'fixture-old', LLM_PROVIDER: 'ollama' };
  let app, url;
  async function stop() {
    if (app?.listening) await new Promise((r) => app.close(r));
  }
  t.after(async () => {
    await stop();
    provider.closeAllConnections();
    await new Promise((r) => provider.close(r));
    await rm(folder, { recursive: true, force: true });
  });
  const start = async (overrides = {}) => {
    await stop();
    app = await createWorkflowServer({ storage, env: { ...env, ...overrides }, demoDelay: 0 });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    url = 'http://127.0.0.1:' + app.address().port;
  };
  await start();
  async function post(body) {
    return fetch(url + '/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task, provider: 'ollama', ...body }) });
  }
  return { seen, start, post,
    async run(body) {
      const res = await post(body);
      assert.equal(res.status, 200);
      const events = (await res.text()).trim().split('\n').map(JSON.parse);
      return events.at(-1).state;
    },
    async get(id) {
      const res = await fetch(url + '/api/history/' + id);
      assert.equal(res.status, 200);
      return res.json();
    },
    async cancel() { assert.equal((await fetch(url + '/api/cancel', { method: 'POST' })).status, 200); },
    raw(id) { return readFile(join(folder, 'runs', id + '.json'), 'utf8'); },
    async index() { return (await fetch(url + '/api/history?summary=1')).json(); },
  };
}

test('真实 HTTP：429、断连、续写、缺失及部分 usage 单独计数并持久化', async (t) => {
  const bench = await fixture(t, ({ item, n, req, reply }) => {
    if (item.node === 'requirements' && n === 1) return reply({}, 429);
    if (item.node === 'design' && n === 1) return req.socket.destroy();
    if (item.node === 'requirements') return reply(response('已分析', usage));
    if (item.node === 'design') return reply(response('架构'));
    if (item.node === 'code' && n === 1) return reply(response('第一段', { total_tokens: 7 }, 'length'));
    return reply(response('第二段', { prompt_tokens: 8, completion_tokens: 5 }));
  });
  const s = await bench.run({ workflow: simple, key: 'synthetic-meter-key' });
  assert.equal(s.status, 'completed');
  assert.equal(s.outputs.code, '第一段第二段');
  assert.deepEqual(bench.seen.map((i) => i.node), ['requirements','requirements','design','design','code','code']);
  const m = requestStats(s);
  assert.equal(m.unknownEarlier, false);
  assert.deepEqual([m.started,m.completed,m.attempts,m.responses,m.successfulResponses,m.noResponse,m.retryAttempts,m.continuations,m.usageResponses], [3,3,6,5,4,1,2,1,3]);
  assert.deepEqual(m.input, { sum: 11, samples: 2, unknown: 4 });
  assert.deepEqual(m.output, { sum: 7, samples: 2, unknown: 4 });
  assert.deepEqual(m.total, { sum: 25, samples: 3, unknown: 3 });
  assert.equal(s.usage.requirements.calls, 1);
  assert.equal(s.usage.code.calls, 2);
  assert.equal(s.usage.design, undefined);
  const disk = await bench.get(s.id);
  assert.deepEqual(requestStats(disk), m);
  const raw = await bench.raw(s.id);
  assert.ok(!raw.includes('synthetic-meter-key'));
  const text = report(disk, ['requirements','design','code'], {requirements:'需求', design:'设计', code:'编码'}, 'stats');
  assert.match(text, /HTTP：6 次客户端发起/);
  assert.match(text, /已知合计 11/);
  assert.match(text, /缺失 usage 不代表免费/);
  t.diagnostic(JSON.stringify({ case: 'retry-and-continuation', observed: bench.seen, measured:m }));
});

test('HTTP：取消正等待模型响应，恢复只做未完成节点；旧模型 pin 不依新默认', async (t) => {
  const held = Promise.withResolvers();
  let blocked = true;
  const bench = await fixture(t, ({ item, res, reply }) => {
    if (item.node === 'design' && blocked) {
      held.resolve();
      return;
    }
    reply(response(item.node, usage));
  });
  const pending = bench.run({ workflow: simple });
  await held.promise;
  let mid;
  for (let i=0; i<100; i++) {
    const idx = await bench.index();
    if (idx[0]) {
      mid = await bench.get(idx[0].id);
      if (requestStats(mid).attempts === 2) break;
    }
    await delay(10);
  }
  assert.equal(requestStats(mid).attempts, 2);
  assert.equal(requestStats(mid).completed, 1);
  await bench.cancel();
  const stopped = await pending;
  assert.equal(stopped.status, 'cancelled');
  const plan = executionPreview(stopped);
  assert.deepEqual(plan.pending, ['design','code']);
  assert.deepEqual(plan.cached, ['requirements']);
  assert.equal(plan.models.design.model, 'fixture-old');
  assert.equal(requestStats(stopped).attempts, 2);
  assert.equal(requestStats(stopped).responses, 1);
  blocked = false;
  await bench.start({ OLLAMA_MODEL:'fixture-new' });
  const resumed = await bench.run({ workflow: simple, resume: true, resumeId: stopped.id });
  assert.equal(resumed.id, stopped.id);
  assert.equal(resumed.status, 'completed');
  const m = requestStats(resumed);
  assert.equal(m.attempts, 4);
  assert.equal(m.responses, 3);
  assert.equal(m.started, 4); assert.equal(m.completed, 3);
  assert.deepEqual(m.cachedSkips, ['requirements']);
  assert.ok(bench.seen.every((x) => x.model === 'fixture-old'));
  assert.deepEqual(bench.seen.map((x) => x.node), ['requirements','design','design','code']);
  t.diagnostic(JSON.stringify({case:'cancel/resume', plan, measured:m, observed:bench.seen}));
});

test('HTTP：并行双审、局部审查重跑缓存、新一轮拒绝扩大受影响范围且不污染父记录', async (t) => {
  const feature = Promise.withResolvers(), quality = Promise.withResolvers();
  let stage = 'parent', rejects = 0;
  const bench = await fixture(t, async ({ item, reply }) => {
    if (stage === 'parent' && item.node === 'features') { feature.resolve(); await quality.promise; }
    if (stage === 'parent' && item.node === 'quality') { quality.resolve(); await feature.promise; }
    if (['features','quality'].includes(item.node)) {
      if (stage === 'child' && item.node === 'features' && rejects++ === 0) return reply(response(reject,usage));
      return reply(response(approve,usage));
    }
    return reply(response(item.node,usage));
  });
  const workflow = { ...dualReviewTemplate(), forceRevisionDemo: false };
  const src = await bench.run({ workflow });
  assert.equal(src.status,'completed');
  const parentRaw = await bench.raw(src.id);
  assert.equal(requestStats(src).attempts, 4);
  const plan = executionPreview(src, 'features');
  assert.deepEqual(plan.pending, ['features']);
  assert.deepEqual(plan.cached,['requirements','code','quality']);
  assert.deepEqual(plan.possibleAdditional,['code','quality']);
  assert.equal(plan.models.features.model,'fixture-old');
  const fork = forkFromNode(src,'features');
  assert.deepEqual(Object.keys(fork.outputs).sort(), [...plan.cached].sort());
  await bench.start({ OLLAMA_MODEL:'fixture-new' });
  stage='child';
  const child = await bench.run({ workflow, resumeId:src.id, rerunNode:'features' });
  assert.equal(child.status,'completed');
  assert.notEqual(child.id,src.id);
  assert.equal(child.parentId,src.id);
  assert.equal(await bench.raw(src.id),parentRaw);
  const m = requestStats(child);
  assert.deepEqual([m.started,m.completed,m.attempts,m.responses,m.usageResponses], [4,4,4,4,4]);
  assert.deepEqual(m.inherited,['requirements']);
  assert.deepEqual(bench.seen.slice(4).map((x)=>x.node).sort(),['code','features','features','quality']);
  assert.ok(bench.seen.every((x)=>x.model==='fixture-old'));
  assert.equal(Object.values(child.usage).reduce((n,x)=>n+x.calls,0),4);
  t.diagnostic(JSON.stringify({case:'parallel-and-fork', preview:plan, measured:m, observed:bench.seen}));
});

test('实际离线模式：节点3次但HTTP0/usage0；旧历史缺失证据显示未知，显式0有效', async (t) => {
  const bench=await fixture(t,()=>{ assert.fail('offline must not call provider'); });
  const s=await bench.run({workflow:simple,demo:true});
  assert.equal(s.status,'completed');
  const m=requestStats(s);
  assert.equal(m.started,3);
  assert.equal(m.attempts,0);
  assert.equal(m.usageResponses,0);
  assert.equal(bench.seen.length,0);
  assert.match(metricLines(s).join('\n'),/模型 HTTP 请求为 0/);
  const old={id:'legacy',status:'completed',outputs:{code:'foo'},usage:{code:{calls:2,total_tokens:5}},events:[]};
  assert.match(metricLines(old).join('\n'),/历史未知/);
  assert.match(metricLines(old).join('\n'),/输入 Token：未知/);
  assert.match(metricLines(old).join('\n'), /兼容 usage 记录.*calls 2；旧归一化总 Token 5/);
  assert.deepEqual(reportedTokens({ input_tokens: 4, output_tokens: 0, cache_creation_input_tokens: 1, cache_read_input_tokens: 2 }),{ reported:true,inputTokens:7,outputTokens:0,totalTokens:7 });
  assert.deepEqual(reportedTokens({total_tokens:9}),{reported:true,inputTokens:null,outputTokens:null,totalTokens:9});
  assert.deepEqual(reportedTokens(undefined),{reported:false,inputTokens:null,outputTokens:null,totalTokens:null});
  const saved=[{round:1},{round:2},{round:3}];
  assert.deepEqual(chooseVersionPair(saved,'0','2'),{before:0,after:2});
  assert.deepEqual(chooseVersionPair(saved,'',''),{before:1,after:2});
});

test('截断审查不续写；HTTP 成功不冒充逻辑审批完成', async (t) => {
  const bench=await fixture(t,({item,reply})=>reply(item.node==='review'
    ?response('{"approved":',usage,'length'):response(item.node,usage)));
  const s=await bench.run({workflow:{parallelPlanning:false, reviewEnabled:true,maxRounds:2}});
  assert.equal(s.status,'failed');
  assert.match(s.error,/审查JSON达到输出上限/);
  const m=requestStats(s);
  assert.deepEqual([m.started,m.completed,m.failed,m.attempts,m.successfulResponses,m.continuations],[4,3,1,4,4,0]);
});
