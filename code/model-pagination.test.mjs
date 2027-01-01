import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { listModels } from './model-api.mjs';

const row = (id) => ({ id });
const page = (ids, more = {}) => ({ body: { data: ids.map(row), ...more } });

// Ordinary synthetic provider on loopback. A request beyond the script fails immediately.
async function fixture(t, pages, protocol = 'messages') {
  const visits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const index = visits.push({
      method: req.method, path: url.pathname, query: [...url.searchParams],
      key: req.headers['x-api-key'], version: req.headers['anthropic-version'],
    }) - 1;
    const reply = pages[index] ?? { status: 409, body: { error: 'unexpected request' } };
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(reply.raw ?? JSON.stringify(reply.body));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    visits,
    list: () => listModels({
      base: 'http://127.0.0.1:' + server.address().port + '/v1',
      protocol, name: 'Fixture', key: 'synthetic-only',
    }),
  };
}

test('Anthropic 跨三页：后页使用原始 last_id，模型 ID 全局去重、排序', async (t) => {
  const first = 'm/a+b &c', second = 'm-beta';
  const f = await fixture(t, [
    page(['z', first], { has_more: true, last_id: first }),
    page(['z', second], { has_more: true, last_id: second }),
    page(['alpha'], { has_more: false, last_id: 'alpha' }),
  ]);
  assert.deepEqual(await f.list(), ['alpha', second, first, 'z']);
  assert.deepEqual(f.visits.map((v) => v.query), [[], [['after_id', first]], [['after_id', second]]]);
  for (const v of f.visits) {
    assert.equal(v.method, 'GET');
    assert.equal(v.path, '/v1/models');
    assert.equal(v.key, 'synthetic-only');
    assert.equal(v.version, '2023-06-01');
  }
});

test('Anthropic 空末页或兼容单页都不要求 last_id、不会再请求', async (t) => {
  for (const [single, ids] of [[page([], { has_more: false, last_id: null }), []], [page(['one']), ['one']]]) {
    const f = await fixture(t, [single]);
    assert.deepEqual(await f.list(), ids);
    assert.deepEqual(f.visits.map((v) => v.query), [[]]);
  }
});

test('非 Anthropic 的 chat / responses 保持原有单页行为', async (t) => {
  for (const protocol of ['chat', 'responses']) {
    const f = await fixture(t, [page(['z', 'a', 'z'], { has_more: true, last_id: 'z' })], protocol);
    assert.deepEqual(await f.list(), ['a', 'z']);
    assert.deepEqual(f.visits.map((v) => v.query), [[]]);
  }
});

test('has_more 为 true 但缺少可用 last_id：不猜游标，不返回残缺目录', async (t) => {
  for (const last_id of [undefined, null, '   ']) {
    const f = await fixture(t, [page(['one'], { has_more: true, last_id })]);
    await assert.rejects(f.list(), /游标|last_id/u);
    assert.equal(f.visits.length, 1);
  }
});

test('Anthropic 若 has_more 有值但不是布尔值，不将损坏的分页当成末页', async (t) => {
  const f = await fixture(t, [page(['one'], { has_more: 'true', last_id: 'one' })]);
  await assert.rejects(f.list(), /分页|标准模型列表/u);
  assert.equal(f.visits.length, 1);
});

test('遇到 A → B → A 游标循环时立即报错', async (t) => {
  const f = await fixture(t, ['m-a', 'm-b', 'm-a'].map((id) => page([id], { has_more: true, last_id: id })));
  await assert.rejects(f.list(), /重复|循环/u);
  assert.deepEqual(f.visits.map((v) => v.query), [[], [['after_id', 'm-a']], [['after_id', 'm-b']]]);
});

test('后页 HTTP 错误不伪装成部分成功', async (t) => {
  const f = await fixture(t, [page(['one'], { has_more: true, last_id: 'one' }), { status: 503, body: {} }]);
  await assert.rejects(f.list(), /HTTP 503/u);
  assert.equal(f.visits.length, 2);
});

test('后页损坏的 JSON 或缺失 data 数组均报错', async (t) => {
  for (const reply of [{ raw: '{' }, { body: { data: null, has_more: false } }]) {
    const f = await fixture(t, [page(['one'], { has_more: true, last_id: 'one' }), reply]);
    await assert.rejects(f.list(), /标准模型列表/u);
    assert.equal(f.visits.length, 2);
  }
});

test('2000 条原有展示上限作用于去重并排序后的完整结果', async (t) => {
  const ids = Array.from({ length: 2000 }, (_, n) => 'z-' + String(n).padStart(4, '0'));
  const f = await fixture(t, [
    page(ids.slice(0, 1000), { has_more: true, last_id: ids[999] }),
    page(ids.slice(1000), { has_more: true, last_id: ids[1999] }),
    page(['a'], { has_more: false }),
  ]);
  assert.deepEqual(await f.list(), ['a', ...ids.slice(0, -1)]);
  assert.equal(f.visits.length, 3);
});
