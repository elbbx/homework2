// Both executors use the same event log and serialized checkpoint queue.
export function trackRun(state, emit, checkpoint) {
  let queue = Promise.resolve();
  let sentInitial = false;
  const event = (detail, includeState = true) => {
    const { output, state: ignored, ...rest } = detail;
    const log = { ...rest, time: new Date().toISOString() };
    state.events.push(log);
    const message = { ...detail, time: log.time };
    if (includeState) {
      if (!emit.compact || !sentInitial || state.status !== 'running') {
        message.state = structuredClone(state);
        sentInitial = true;
      } else {
        const { nodeStates, round, phase, timings } = state;
        message.progress = structuredClone({ nodeStates, round, phase, timings });
      }
    }
    emit(message);
  };
  const modelEvent = (detail) => event(detail, false);
  const persist = () => {
    const snapshot = structuredClone(state);
    queue = queue
      .catch(() => {})
      .then(async () => {
        try {
          await checkpoint(snapshot);
        } catch (first) {
          event({ type: 'checkpoint-retry', error: first.message }, false);
          try {
            await checkpoint(snapshot);
          } catch (cause) {
            throw Error('检查点保存失败：' + cause.message, { cause });
          }
        }
      });
    return queue;
  };
  async function fail(error, signal) {
    state.status = signal?.aborted ? 'cancelled' : 'failed';
    state.error = error.message;
    state.retryable = !error.limitReached;
    delete state.completedAt;
    try {
      await persist();
    } catch (saveError) {
      state.error = saveError.message;
    }
    event({ type: state.status, agent: error.agent || state.phase, error: state.error });
    return state;
  }
  return { event, modelEvent, persist, fail };
}

export function reviewLimit(agent, message) {
  return Object.assign(Error(message), { agent, limitReached: true });
}
