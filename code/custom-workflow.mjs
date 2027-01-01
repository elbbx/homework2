import { trackRun, reviewLimit } from './run-state.mjs';
import { validateCustomConfig } from './custom-config.mjs';

export async function customWorkflow({
  task,
  call,
  emit = () => {},
  initial,
  signal,
  config,
  checkpoint = async () => {},
  parseReview,
}) {
  const plan = validateCustomConfig(config || initial?.config);
  const state = initial
    ? structuredClone(initial)
    : {
        id: crypto.randomUUID(),
        task,
        createdAt: new Date().toISOString(),
        outputs: {},
        messages: [],
        timings: {},
        events: [],
        nodeStates: {},
      };
  Object.assign(state, { config: plan, status: 'running' });
  state.attempts ||= {};
  state.feedback ||= {};
  state.iterations ||= [];
  delete state.error;
  delete state.completedAt;
  delete state.retryable;
  const { event, modelEvent, beforeModel, persist, fail } = trackRun(state, emit, checkpoint);
  const done = (id) => state.nodeStates[id]?.status === 'done';
  function reviewsUsed(id) {
    // Older in-flight forks had no baseline, but their event log was fork-local.
    if (state.parentId && !state.inheritedReviewAttempts)
      return state.events.filter((e) => e.type === 'done' && e.agent === id).length;
    return (state.attempts[id] || 0) - (state.inheritedReviewAttempts?.[id] || 0);
  }
  function descendants(id, set = new Set([id])) {
    for (const n of plan.nodes)
      if (n.dependsOn.includes(id) && !set.has(n.id)) {
        set.add(n.id);
        descendants(n.id, set);
      }
    return set;
  }
  function ancestors(id, set = new Set()) {
    for (const p of plan.nodes.find((n) => n.id === id).dependsOn) {
      if (!set.has(p)) {
        set.add(p);
        ancestors(p, set);
      }
    }
    return set;
  }
  async function run(n, snapshot) {
    signal?.throwIfAborted();
    state.phase = n.id;
    const round = (state.attempts[n.id] || 0) + 1;
    state.nodeStates[n.id] = { status: 'running', round };
    event({ type: 'start', agent: n.id, role: n.role, round });
    try {
      await beforeModel();
      signal?.throwIfAborted();
      const start = Date.now();
      const upstream = Object.fromEntries(
        (n.context === 'direct' ? n.dependsOn : [...ancestors(n.id)])
          .filter((id) => Object.hasOwn(snapshot, id))
          .map((id) => [id, snapshot[id]])
      );
      const extra =
        n.type === 'review'
          ? '\n只返回JSON：{"approved":true或false,"issues":["具体问题"]}。通过时issues必须为空数组，拒绝时至少列出一个具体问题。不得声称已经执行代码。'
          : '';
      const feedback = Object.fromEntries(
        plan.nodes
          .filter((r) => r.type === 'review' && r.retryTarget === n.id && state.feedback[r.id])
          .map((r) => [r.id, state.feedback[r.id]])
      );
      const lastVersion = state.iterations.findLastIndex((i) => i.node === n.id);
      // A review can itself be the target of a higher-level review. Include its
      // previous decision for a new veto directed at it, but not when it merely
      // re-evaluates a revised upstream artifact. Pending older feedback still
      // reaches it independently of previousOutput.
      const revisingReview = n.type === 'review' && lastVersion !== -1 &&
        state.iterations.slice(lastVersion + 1).some(
          (i) => Object.hasOwn(feedback, i.node) && i.review?.approved === false
        );
      const previousOutput =
        lastVersion !== -1 && (n.type !== 'review' || revisingReview)
          ? state.iterations[lastVersion].output
          : undefined;
      const output = await call(
        {
          id: n.id,
          name: n.name,
          role: n.role,
          prompt: n.prompt + extra,
          nodeType: n.type,
          custom: true,
        },
        JSON.stringify({
          task: state.task,
          upstream,
          feedback,
          previousOutput,
          nodeId: n.id,
          round,
          config: plan,
        }),
        modelEvent
      );
      signal?.throwIfAborted();
      if (typeof output !== 'string' || !output.trim()) throw Error('模型返回空内容');
      const review = n.type === 'review' ? parseReview(output) : undefined;
      if (review?.approved) delete state.feedback[n.id];
      state.outputs[n.id] = output;
      state.attempts[n.id] = round;
      state.timings[n.id] = (state.timings[n.id] || 0) + Date.now() - start;
      state.nodeStates[n.id] = { status: 'done', round };
      state.iterations.push({ node: n.id, round, output, ...(review ? { review } : {}) });
      state.messages.push({
        from: n.id,
        to:
          review && !review.approved
            ? n.retryTarget
            : plan.nodes.filter((x) => x.dependsOn.includes(n.id)).map((x) => x.id),
        content: output,
        role: n.role,
        round,
        time: new Date().toISOString(),
      });
      event({ type: 'done', agent: n.id, role: n.role, round, output });
    } catch (error) {
      state.nodeStates[n.id] = {
        status: signal?.aborted ? 'cancelled' : 'failed',
        round,
        error: error.message,
      };
      event({ type: 'node-failed', agent: n.id, error: error.message });
      await persist();
      error.agent = n.id;
      throw error;
    }
    await persist();
  }
  try {
    // Check every veto together, before invalidating any shared descendants.
    async function decide(batch) {
      const reviews = batch
        .filter((n) => n.type === 'review')
        .map((node) => ({
          node,
          review: parseReview(state.outputs[node.id]),
          round: state.attempts[node.id],
        }));
      const affected = new Set(),
        rejected = [];
      for (const { node, review, round } of reviews) {
        event({
          type: 'branch',
          agent: node.id,
          round,
          approved: review.approved,
          issues: review.issues,
          to: review.approved ? 'downstream' : node.retryTarget,
        });
        if (review.approved) {
          delete state.feedback[node.id];
          continue;
        }
        rejected.push({ node, review, round });
        state.feedback[node.id] = review;
        for (const id of descendants(node.retryTarget)) affected.add(id);
      }
      for (const node of plan.nodes) {
        if (node.type !== 'review' || !affected.has(node.id)) continue;
        if (reviewsUsed(node.id) >= node.maxRounds)
          throw reviewLimit(
            node.id,
            '节点' + node.name + '达到' + node.maxRounds + '轮审查上限，无法继续返工'
          );
      }
      delete state.batch;
      if (!rejected.length) return;
      for (const id of affected) {
        delete state.outputs[id];
        state.nodeStates[id] = { status: 'waiting' };
      }
      for (const { node, review, round } of rejected)
        event({
          type: 'loop',
          agent: node.retryTarget,
          from: node.id,
          round: round + 1,
          issues: review.issues,
        });
      await persist();
    }
    // Compatibility with checkpoints from before batch membership was saved.
    if (!state.batch)
      await decide(
        plan.nodes.filter(
          (n) => n.type === 'review' && done(n.id) && !parseReview(state.outputs[n.id]).approved
        )
      );
    while (state.batch || !plan.nodes.every((n) => done(n.id))) {
      signal?.throwIfAborted();
      // After a restart, finish missing siblings before allowing their successors.
      const batch = state.batch
        ? plan.nodes.filter((n) => state.batch.includes(n.id))
        : plan.nodes.filter((n) => !done(n.id) && n.dependsOn.every(done));
      if (!batch.length) throw Error('无可执行节点，请检查依赖状态');
      state.batch = batch.map((n) => n.id);
      const ready = batch.filter((n) => !done(n.id));
      const snapshot = structuredClone(state.outputs);
      if (ready.length > 1) event({ type: 'parallel', phase: 'start', agents: ready.map((n) => n.id) });
      const results = await Promise.allSettled(ready.map((n) => run(n, snapshot)));
      if (ready.length > 1) event({ type: 'parallel', phase: 'end', agents: ready.map((n) => n.id) });
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) throw failure.reason;
      await decide(batch);
    }
    signal?.throwIfAborted();
    state.phase = 'completed';
    state.status = 'completed';
    state.completedAt = new Date().toISOString();
    await persist();
    event({ type: 'completed' });
    return state;
  } catch (error) {
    return fail(error, signal);
  }
}
