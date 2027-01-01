// Fork a completed run. Reuse only valid ancestors and unrelated branches.
// Keep the original run immutable, including its usage and review history.
export function forkFromNode(source, target) {
  if (source.status !== 'completed') throw Error('只能从已完成的记录重新执行节点');
  const { config } = source;
  if (!config) throw Error('旧记录缺少编排，无法单独重跑');
  const custom = config.kind === 'custom';
  const graph = custom
    ? config.nodes
    : [
        { id: 'requirements', dependsOn: [] },
        { id: 'design', dependsOn: ['requirements'] },
        ...(config.parallelPlanning ? [{ id: 'testplan', dependsOn: ['requirements'] }] : []),
        { id: 'code', dependsOn: ['design', ...(config.parallelPlanning ? ['testplan'] : [])] },
        ...(config.reviewEnabled ? [{ id: 'review', dependsOn: ['code'] }] : []),
      ];
  if (!graph.some((n) => n.id === target)) throw Error('请选择要重新执行的节点');
  const affected = new Set([target]);
  for (const id of affected) for (const n of graph) if (n.dependsOn.includes(id)) affected.add(n.id);
  const copy = structuredClone(source);
  Object.assign(copy, {
    id: crypto.randomUUID(),
    parentId: source.id,
    rerunNode: target,
    createdAt: new Date().toISOString(),
    events: [],
    usage: {},
    timings: {},
    feedback: {},
  });
  delete copy.batch;
  delete copy.completedAt;
  delete copy.phase;
  for (const id of affected) {
    delete copy.outputs[id];
    delete copy.nodeStates[id];
    if (copy.attempts) delete copy.attempts[id];
  }
  copy.messages = copy.messages.filter((m) => !affected.has(m.from));
  if (custom) {
    copy.iterations = copy.iterations.filter((i) => !affected.has(i.node));
    // Cached artifacts retain their version numbers and history. Their reviews
    // were paid for in the parent; do not charge them to this new run's limit.
    // Recompute from the retained versions, including when forking another fork.
    copy.inheritedReviewAttempts = Object.fromEntries(
      graph
        .filter((n) => n.type === 'review' && copy.attempts?.[n.id])
        .map((n) => [n.id, copy.attempts[n.id]])
    );
  } else if (affected.has('code')) {
    copy.round = 1;
    copy.iterations = [];
    delete copy.reviewStartRound;
  } else {
    // Only the review is being rerun. Keep the code's actual version and its
    // prior versions/messages; the review decisions themselves are invalidated.
    // Start a fresh review budget at that version instead of renumbering it.
    const round = copy.nodeStates.code.round ?? copy.round ?? 1;
    copy.round = round;
    copy.nodeStates.code.round = round;
    copy.reviewStartRound = round;
    copy.iterations = (copy.iterations || [])
      .filter((i) => i.code && i.round < round)
      .map(({ round, code }) => ({ round, code }));
    copy.iterations.push({ round, code: copy.outputs.code });
  }
  copy.events.push({
    type: 'rerun',
    agent: target,
    parentId: source.id,
    time: copy.createdAt,
    affected: [...affected],
  });
  return copy;
}
