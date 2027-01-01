export const legacyWorkflowConfig=Object.freeze({parallelPlanning:false,reviewEnabled:false,maxRounds:1,forceRevisionDemo:false,agentPrompts:Object.freeze({})});

// A saved run owns its execution plan. Editing the next run must not change it.
export function executionConfig(state,draft){
 const hasRun=!!state?.id||Object.keys(state?.outputs||{}).length>0;
 return hasRun?(state.config||legacyWorkflowConfig):draft;
}
export function needsBackendRestart(config){return !config?.workflow||!config?.providers;}


// A review-only fork inherits an existing code version. Its review allowance
// starts over; the absolute code version is not the current budget count.
export function presetReviewLabel(state) {
  const start = state?.reviewStartRound, round = state?.round;
  if (state?.config?.kind === 'custom' || !state?.config?.reviewEnabled ||
      !Number.isInteger(start) || !Number.isInteger(round)) return null;
  const localRound = round - start + 1;
  return '编码版本第 ' + round + ' 轮 · 本次审查第 ' + localRound + '/' + state.config.maxRounds + ' 轮';
}
