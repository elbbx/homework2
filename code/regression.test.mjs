import test from 'node:test';
import assert from 'node:assert/strict';
import { workflow, parseReview, demo } from './workflow.mjs';
import { customTemplate } from './custom-config.mjs';
const node = (id, dependsOn = []) => ({
  id,
  name: id,
  role: id,
  prompt: '检查输入',
  type: 'agent',
  dependsOn,
});
const judge = (id, maxRounds = 2) => ({
  ...node(id, ['build']),
  type: 'review',
  retryTarget: 'build',
  maxRounds,
});
const plan = (reviews = [judge('a'), judge('b')]) => ({
  kind: 'custom',
  forceRevisionDemo: true,
  nodes: [
    node('build'),
    ...reviews,
    node(
      'release',
      reviews.map((r) => r.id)
    ),
  ],
});
const accept = JSON.stringify({ approved: true, issues: [] });
const reject = (id) => JSON.stringify({ approved: false, issues: [id] });

test('并行审查只要有一个达到拒绝上限，任意排列都阻止交付', async () => {
  for (const pair of [
    [judge('a'), judge('b', 1)],
    [judge('b', 1), judge('a')],
  ]) {
    const s = await workflow({ task: 'task', config: plan(pair), call: demo });
    assert.equal(s.status, 'failed');
    assert.equal(s.retryable, false);
    assert.equal(s.outputs.release, undefined);
    assert.equal(s.attempts.build, 1);
    assert.equal(s.events.filter((e) => e.type === 'branch').length, 2);
  }
});
test('审查合并反馈，交付时清除过期意见，重启后只补缺失的同批节点', async () => {
  const inputs = [];
  let checkpoint;
  const call = async (a, txt) => {
    const data = JSON.parse(txt);
    inputs.push(data);
    if (a.nodeType === 'review') return data.round === 1 ? reject(a.id) : accept;
    return a.id + data.round;
  };
  const first = await workflow({
    config: plan(),
    task: 'test',
    call,
    checkpoint: async (s) => {
      if (!checkpoint && s.outputs.a && !s.outputs.b) checkpoint = s;
    },
  });
  assert.equal(first.status, 'completed');
  assert.ok(checkpoint);
  inputs.length = 0;
  const s = await workflow({ initial: checkpoint, call });
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    inputs.map((i) => i.nodeId),
    ['b', 'build', 'a', 'b', 'release']
  );
  assert.equal(inputs[1].previousOutput, 'build1');
  assert.deepEqual(Object.keys(inputs[1].feedback).sort(), ['a', 'b']);
  assert.deepEqual(inputs.at(-1).feedback, {});
  assert.deepEqual(s.feedback, {});
  assert.equal(inputs[2].previousOutput, undefined);
});
test('第二轮编码或审查失败时不把上轮结果冒充当前产物', async () => {
  for (const stage of ['code', 'review']) {
    const s = await workflow({
      task: 'test',
      config: {},
      call: async (a, txt) => {
        const d = JSON.parse(txt);
        if (d.round === 2 && a.id === 'code') {
          assert.equal(d.previousOutput, 'code1');
          assert.deepEqual(d.feedback.issues, ['修复']);
        }
        if (d.round === 2 && a.id === stage) throw Error('暂时中断');
        return a.id === 'review' ? reject('修复') : a.id + d.round;
      },
    });
    assert.equal(s.status, 'failed');
    assert.equal(s.error, '暂时中断');
    assert.equal(s.outputs.review, undefined);
    assert.equal(s.outputs.code, stage === 'code' ? undefined : 'code2');
    assert.equal(s.iterations[0].code, 'code1');
    assert.equal(s.iterations[0].review.approved, false);
    const retry = await workflow({
      initial: s,
      call: async (a) => (a.id === 'review' ? accept : 'code2'),
    });
    assert.equal(retry.status, 'completed');
    assert.equal(retry.outputs.review, accept);
  }
});
test('审查通过必须没有遗留问题，轮数耗尽不可恢复', async () => {
  assert.throws(() => parseReview('{"approved":true,"issues":["缺少功能"]}'), /issues/);
  const s = await workflow({
    config: { maxRounds: 1, forceRevisionDemo: true },
    task: 'task',
    call: demo,
  });
  assert.equal(s.retryable, false);
});
test('检查点偶发写入错误会重试，首个检查点持续失败则不调用模型；后续保存失败仍保留完成节点', async () => {
  for (const config of [{}, customTemplate()]) {
    let writes = 0;
    const s = await workflow({
      config,
      task: 'test',
      call: demo,
      checkpoint: async () => {
        if (++writes === 1) throw Error('busy');
      },
    });
    assert.equal(s.status, 'completed');
    assert.ok(writes >= 5);
    assert.equal(s.events.filter((e) => e.type === 'checkpoint-retry').length, 1);
    let calls = 0;
    const fail = await workflow({
      config,
      task: 'test',
      call: (...args) => { calls++; return demo(...args); },
      checkpoint: async () => {
        throw Error('disk');
      },
    });
    assert.equal(fail.status, 'failed');
    assert.match(fail.error, /检查点/);
    assert.equal(calls, 0);
    assert.equal(fail.outputs.requirements, undefined);
    const lateFailure = await workflow({
      config,
      task: 'test',
      call: demo,
      checkpoint: async (s) => {
        if (s.outputs.requirements) throw Error('disk');
      },
    });
    assert.equal(lateFailure.status, 'failed');
    assert.match(lateFailure.error, /检查点/);
    assert.equal(lateFailure.nodeStates.requirements.status, 'done');
  }
});
test('模型重试与续写进入历史，恢复设计时不混入并行分支', async () => {
  const failed = await workflow({
    task: 'test',
    config: {},
    call: async (a, txt, log) => {
      if (a.id === 'design') throw Error('offline');
      if (a.id === 'requirements')
        for (const type of ['retry', 'continuation']) log({ type, agent: a.id, attempt: 1 });
      return demo(a, txt);
    },
  });
  const s = await workflow({
    initial: failed,
    call: async (a, txt) => {
      if (a.id === 'design') assert.deepEqual(Object.keys(JSON.parse(txt).upstream), ['requirements']);
      return demo(a, txt);
    },
  });
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    s.events.filter((e) => e.attempt).map((e) => e.type),
    ['retry', 'continuation']
  );
});
