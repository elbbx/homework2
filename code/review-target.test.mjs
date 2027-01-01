import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWorkflowServer } from './server-app.mjs';

const approval = JSON.stringify({ approved: true, issues: [] });
const reject = (issue) => JSON.stringify({ approved: false, issues: [issue] });
const node = (id, dependsOn = [], extra = {}) => ({
  id, name: id, role: '核验角色-' + id, prompt: '完成-' + id, type: 'agent', dependsOn, ...extra,
});
const review = (id, dependsOn, retryTarget) =>
  node(id, dependsOn, { type: 'review', retryTarget, maxRounds: 3 });

// Real app HTTP endpoint and production model protocol; only the external model's
// response is deterministic. No provider account, key, or project data is used.
async function fixture(t, modelOutput) {
  const folder = await mkdtemp(join(tmpdir(), 'hw2-review-target-'));
  const requests = [];
  const endpoint = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    const input = JSON.parse(payload.messages.at(-1).content);
    requests.push(input);
    const content = modelOutput(input);
    res.setHeader('Content-Type', 'application/json');
    if (content === null) {
      res.writeHead(400);
      res.end('{}');
    } else {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    }
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const app = await createWorkflowServer({
    storage: pathToFileURL(folder + '/'),
    env: { OLLAMA_BASE_URL: 'http://127.0.0.1:' + endpoint.address().port + '/v1' },
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const url = 'http://127.0.0.1:' + app.address().port;
  t.after(async () => {
    for (const server of [app, endpoint]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(folder, { recursive: true, force: true });
  });
  const run = async (workflow, selection = {}) => {
    const response = await fetch(url + '/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: '多级验收', provider: 'ollama', model: 'protocol-fixture', workflow, ...selection }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return JSON.parse((await response.text()).trim().split('\n').at(-1)).state;
  };
  return { requests, run };
}
const graph = {
  kind: 'custom',
  nodes: [node('draft'), review('audit', ['draft'], 'draft'), review('meta', ['audit'], 'audit'), node('release', ['meta'])],
};

test('HTTP 多级审查直接返工上游审核：传入上版真实判断与本轮意见；普通复审不传旧判断', async (t) => {
  const f = await fixture(t, (input) => {
    if (input.nodeId === 'meta') return input.round === 1 ? reject('上一次判断漏掉边界') : approval;
    if (input.nodeId === 'audit') return input.round === 2 ? reject('稿件需要改正') : approval;
    return input.nodeId + '-v' + input.round;
  });
  const result = await f.run(graph);
  assert.equal(result.status, 'completed', result.error);
  const audits = f.requests.filter((r) => r.nodeId === 'audit');
  assert.equal(audits.length, 3);
  assert.equal(audits[0].previousOutput, undefined);
  assert.equal(audits[1].upstream.draft, 'draft-v1');
  assert.deepEqual(audits[1].feedback.meta, { approved: false, issues: ['上一次判断漏掉边界'] });
  assert.equal(audits[1].previousOutput, approval);
  assert.equal(audits[2].upstream.draft, 'draft-v2');
  // Meta's earlier feedback is still pending, but this repeat is caused by
  // audit's own rejection and an updated draft, not a new meta-review veto.
  assert.deepEqual(audits[2].feedback.meta, { approved: false, issues: ['上一次判断漏掉边界'] });
  assert.equal(audits[2].previousOutput, undefined);
  const meta = f.requests.filter((r) => r.nodeId === 'meta');
  assert.equal(meta[1].previousOutput, undefined); // only re-evaluating a revised upstream
  assert.equal(meta[1].upstream.audit, approval);
  assert.equal(result.feedback.meta, undefined);
  t.diagnostic(JSON.stringify({ audits, meta, status: result.status }));
});

test('HTTP 普通审查因新版上游被刷新：即使存在旧判定也不传该判定', async (t) => {
  const f = await fixture(t, (input) =>
    input.nodeId === 'audit' ? (input.round === 1 ? reject('需改稿') : approval) : 'draft-v' + input.round);
  const result = await f.run({ kind: 'custom', nodes: [node('draft'), review('audit', ['draft'], 'draft')] });
  assert.equal(result.status, 'completed');
  const audits = f.requests.filter((r) => r.nodeId === 'audit');
  assert.equal(audits[1].upstream.draft, 'draft-v2');
  assert.deepEqual(audits[1].feedback, {});
  assert.equal(audits[1].previousOutput, undefined);
});

test('HTTP 明确返工审查节点失败后恢复，保留相同轮次的旧判断与反馈', async (t) => {
  let interrupt = true;
  const f = await fixture(t, (input) => {
    if (input.nodeId === 'meta') return input.round === 1 ? reject('重新核查上一判断') : approval;
    if (input.nodeId === 'audit') return input.round === 2 && interrupt ? null : approval;
    return 'draft';
  });
  const first = await f.run(graph);
  assert.equal(first.status, 'failed');
  assert.equal(first.attempts.audit, 1);
  assert.equal(first.outputs.audit, undefined);
  interrupt = false;
  f.requests.length = 0;
  const second = await f.run(graph, { resume: true, resumeId: first.id });
  assert.equal(second.id, first.id);
  assert.equal(second.status, 'completed', second.error);
  assert.deepEqual(f.requests.map((r) => r.nodeId), ['audit', 'meta', 'release']);
  assert.equal(f.requests[0].round, 2);
  assert.equal(f.requests[0].previousOutput, approval);
  assert.deepEqual(f.requests[0].feedback.meta.issues, ['重新核查上一判断']);
  t.diagnostic(JSON.stringify({ failed: first.status, restored: second.status, id: second.id, calls: f.requests }));
});
