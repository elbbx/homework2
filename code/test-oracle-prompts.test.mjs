import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { createPresetConfig } from './preset-catalog.mjs';
import { customTemplate } from './custom-config.mjs';

const task =
  '区间任意顺序输入、合并重叠或相邻项、所有分离项保留，返回排序后的新列表、不修改输入。' +
  '非法输入抛ValueError。[[9,11],[0,2],[4,6]] 三项互不相交，应全部保留。只修缺陷、保留接口与文件。';
const good = JSON.stringify({ approved: true, issues: [] });
const issue = 'A03｜tests/test_ranges.py:test_disjoint｜原规则要求所有分离区间保留，期望漏掉[9,11]｜只修错误断言并保留覆盖';
const bad = JSON.stringify({ approved: false, issues: [issue] });
const wrongArtifact = '完整项目（受控文本示例）\n```python tests/test_ranges.py\nassert merge_ranges([[9,11],[0,2],[4,6]]) == [[0,2],[4,6]]\n```';
const correctedArtifact = '完整项目（受控文本示例）\n```python tests/test_ranges.py\nassert merge_ranges([[9,11],[0,2],[4,6]]) == [[0,2],[4,6],[9,11]]\n```';

async function realEntry(t, revise = false) {
  const dir = await mkdtemp(join(tmpdir(), 'hw2-oracle-prompts-'));
  const calls = [];
  const endpoint = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = JSON.parse(Buffer.concat(chunks));
    const input = JSON.parse(raw.messages.at(-1).content);
    const system = raw.messages[0].content;
    calls.push({ path: req.url, model: raw.model, input, system });
    const review = ['review', 'features', 'quality', 'plan_review', 'verification'].includes(input.nodeId);
    const content = review
      ? (revise && input.nodeId === 'verification' && input.round === 1 ? bad : good)
      : (revise && input.nodeId === 'code' ? (input.round === 1 ? wrongArtifact : correctedArtifact) : input.nodeId + '-v' + input.round);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  });
  let proc, exited;
  t.after(async () => {
    if (proc) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      await exited;
    }
    endpoint.closeAllConnections();
    if (endpoint.listening) await new Promise((resolve) => endpoint.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, 'code'));
  const src = new URL('./', import.meta.url);
  for (const n of (await readdir(src)).filter((name) =>
    (name.endsWith('.mjs') && !name.endsWith('.test.mjs')) || name.endsWith('.js') || name.endsWith('.css')))
    await copyFile(new URL(n, src), join(dir, 'code', n));
  await copyFile(new URL('../index.html', src), join(dir, 'index.html'));
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const env = { PORT: '0', OPEN_BROWSER: '0', OLLAMA_BASE_URL: 'http://127.0.0.1:' + endpoint.address().port + '/v1' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  proc = spawn(process.execPath, [join(dir, 'code', 'server.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = once(proc, 'exit');
  const [line] = await once(createInterface({ input: proc.stdout }), 'line', { signal: AbortSignal.timeout(10000) });
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url, line);
  const run = async workflow => {
    calls.length = 0;
    const res = await fetch(url + '/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workflow, task, provider: 'ollama', model: 'oracle-protocol-fixture' }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return JSON.parse((await res.text()).trim().split('\n').at(-1)).state;
  };
  return { url, run, calls };
}

// Contracts are checked on actual transmitted system prompts, not inferred
// from config files. They do not claim the deterministic mock is a real model.
const roles = {
  standard: { spec:'requirements', plan:'testplan', code:'code', reviews:['review'], count:5 },
  quick: { spec:'requirements', plan:'design', code:'code', reviews:[], count:3 },
  assured: { spec:'requirements', plan:'testplan', code:'code', reviews:['features','quality'], count:6 },
  plan: { spec:'requirements', plan:'design', reviews:['plan_review'], count:3 },
  repair: { spec:'scope', plan:'regression_plan', code:'code', reviews:['verification'], count:5 },
  'legacy-enhanced': { spec:'requirements', plan:'testplan', code:'code', reviews:['review'], count:5 },
  'legacy-sequential': { spec:'requirements', plan:'design', code:'code', reviews:[], count:3 },
  'legacy-dual': { spec:'requirements', code:'code', reviews:['features','quality'], count:4 },
  'custom-initial': { spec:'requirements', plan:'design', code:'code', reviews:[], count:3 },
};

function contractFor(calls, role) {
  return calls.find(c => c.input.nodeId === role)?.system || '';
}

function assertSpec(system) {
  assert.match(system, /F\/A|F01/);
  assert.match(system, /独立推导预期/);
  assert.match(system, /完整预期|完整结果/);
}
function assertPlan(system) {
  assert.match(system, /独立推导预期/);
  assert.match(system, /不从被测实现/);
  assert.match(system, /分离|不相交/);
  assert.match(system, /逐项/);
}
function assertCode(system) {
  assert.match(system, /独立推导预期/);
  assert.match(system, /不从被测实现/);
  assert.match(system, /完整结果/);
  assert.match(system, /正确测试/);
  assert.match(system, /错误断言/);
  assert.match(system, /需求证据/);
  assert.match(system, /不.*删|不得.*删/);
  assert.match(system, /外部验收反馈/);
  assert.match(system, /完整.*源码|完整.*工程|完整.*代码/);
  assert.match(system, /不得声称|不要声称/);
}
function assertReview(system) {
  assert.match(system, /独立.*逐例|逐例.*独立/);
  assert.match(system, /错误断言/);
  assert.match(system, /正确实现/);
  assert.match(system, /完整|每项/);
  assert.match(system, /静态审查/);
  assert.match(system, /approved/);
  assert.match(system, /issues/);
  assert.match(system, /不得.*实际测试|不得.*执行|不要.*执行|不得.*运行/);
}

for (const [id, expected] of Object.entries(roles)) {
  test('真实服务模型请求含独立验收判据：' + id, { timeout: 20000 }, async t => {
    const { run, calls } = await realEntry(t);
    const graph = id === 'custom-initial'
      ? customTemplate()
      : createPresetConfig(id);
    if (id === 'legacy-dual') graph.forceRevisionDemo = false; // actual real-mode form submission
    const result = await run(graph);
    assert.equal(result.status,'completed',result.error);
    assert.equal(calls.length,expected.count);
    assert.ok(calls.every(c => c.path === '/v1/chat/completions' && c.model === 'oracle-protocol-fixture' && c.input.task === task));
    t.diagnostic(JSON.stringify({ id, calls: calls.map(({input,system})=>({node:input.nodeId,round:input.round,system})) }));
    assertSpec(contractFor(calls, expected.spec));
    if (expected.plan) assertPlan(contractFor(calls, expected.plan));
    if (expected.code) assertCode(contractFor(calls, expected.code));
    for (const role of expected.reviews) {
      const prompt = contractFor(calls, role);
      if (role === 'plan_review') {
        assert.match(prompt, /独立.*逐例|逐例.*独立/);
        assert.match(prompt, /预期/);
        assert.match(prompt, /静态审查/);
      } else assertReview(prompt);
    }
  });
}

test('真实服务定向修复：审查否决错误测试预期，复修只传上一产物与具体证据并保留测试合同', { timeout: 20000 }, async t => {
  const { run, calls } = await realEntry(t, true);
  const result = await run(createPresetConfig('repair'));
  assert.equal(result.status, 'completed', result.error);
  assert.equal(calls.length,7);
  const generated = calls.filter(c => c.input.nodeId === 'code');
  const reviews = calls.filter(c => c.input.nodeId === 'verification');
  assert.equal(generated.length, 2);
  assert.equal(generated[1].input.previousOutput, wrongArtifact);
  assert.deepEqual(generated[1].input.feedback.verification.issues, [issue]);
  assert.equal(reviews[1].input.upstream.code, correctedArtifact);
  assert.equal(result.outputs.code, correctedArtifact);
  t.diagnostic(JSON.stringify({ calls: calls.map(({input})=>input.nodeId+'#'+input.round), feedback: generated[1].input.feedback,
    previousOutput: generated[1].input.previousOutput, revised: result.outputs.code }));
  assertCode(generated[1].system);
  assertReview(reviews[0].system);
  assertReview(reviews[1].system);
});

test('真实服务静态资源包含共享验收合同，旧自定义保存配置不会被隐式改写', { timeout: 20000 }, async t => {
  const { run, url, calls } = await realEntry(t);
  const config = {
    kind:'custom', forceRevisionDemo:false,
    nodes:[
      {id:'brief',name:'旧需求',role:'旧需求角色',type:'agent',prompt:'历史用户自定义原始提示A',dependsOn:[]},
      {id:'ship',name:'旧编码',role:'旧编码角色',type:'agent',prompt:'历史用户自定义原始提示B',dependsOn:['brief']},
    ],
  };
  const result = await run(config);
  assert.equal(result.status,'completed');
  assert.deepEqual(result.config,config);
  assert.ok(calls[0].system.includes(config.nodes[0].prompt));
  assert.ok(!calls[0].system.includes('独立推导预期'));
  const assets = await Promise.all(['/code/preset-catalog.mjs','/code/custom-config.mjs','/code/acceptance-prompts.mjs'].map(p=>fetch(url+p)));
  assert.deepEqual(assets.map(r=>r.status),[200,200,200]);
  assert.match(await assets[2].text(),/oracleImplementation/);
});
