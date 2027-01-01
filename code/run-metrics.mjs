// Pure shared metrics and plan helpers. No endpoints, credentials or model calls.
const validNumber = (n) => Number.isSafeInteger(n) && n >= 0;
export function reportedTokens(raw) {
  const reported = !!raw && typeof raw === 'object' && !Array.isArray(raw);
  if (!reported) return { reported: false, inputTokens: null, outputTokens: null, totalTokens: null };
  const input = raw.prompt_tokens ?? raw.input_tokens;
  const output = raw.completion_tokens ?? raw.output_tokens;
  const caches = ['cache_creation_input_tokens', 'cache_read_input_tokens']
    .map((key) => Object.hasOwn(raw, key) ? raw[key] : 0);
  const inputTokens = validNumber(input) && caches.every(validNumber) && validNumber(input + caches[0] + caches[1])
    ? input + caches[0] + caches[1] : null;
  const outputTokens = validNumber(output) ? output : null;
  const totalTokens = validNumber(raw.total_tokens) ? raw.total_tokens
    : inputTokens !== null && outputTokens !== null && validNumber(inputTokens + outputTokens)
      ? inputTokens + outputTokens : null;
  return { reported, inputTokens, outputTokens, totalTokens };
}

export function workflowNodes(config) {
  if (config?.kind === 'custom') return config.nodes;
  return [
    { id: 'requirements', dependsOn: [] },
    { id: 'design', dependsOn: ['requirements'] },
    ...(config?.parallelPlanning ? [{ id: 'testplan', dependsOn: ['requirements'] }] : []),
    { id: 'code', dependsOn: ['design', ...(config?.parallelPlanning ? ['testplan'] : [])] },
    ...(config?.reviewEnabled ? [{ id: 'review', dependsOn: ['code'], type: 'review', retryTarget: 'code' }] : []),
  ];
}
export function affectedPlan(config, target) {
  const graph = workflowNodes(config);
  if (!graph.some((n) => n.id === target)) throw Error('请选择要重新执行的节点');
  const affected = new Set([target]);
  for (const id of affected) for (const n of graph) if (n.dependsOn.includes(id)) affected.add(n.id);
  return { graph, affected };
}
function done(s, id) {
  const state = s.nodeStates?.[id];
  const custom = s.config?.kind === 'custom';
  return state ? state.status === 'done' &&
    (custom || !['code', 'review'].includes(id) || state.round === (s.round || 1))
    : !custom && Object.hasOwn(s.outputs || {}, id);
}

export function executionPreview(s, target) {
  if (!s?.config) return null;
  const graph = workflowNodes(s.config);
  const affected = target ? affectedPlan(s.config, target).affected : new Set();
  const pending = graph.filter((n) => affected.has(n.id) || !done(s, n.id)).map((n) => n.id);
  const cached = graph.filter((n) => !pending.includes(n.id)).map((n) => n.id);
  const pinned = (id) => {
    const node = graph.find((n) => n.id === id);
    const provider = node.provider || s.provider || 'qwen';
    const pin = s.executionModels?.[id];
    // Same public identity source and conservative fallback as run-models.
    if (pin && pin.provider === provider && typeof pin.model === 'string' && (!node.model || node.model === pin.model))
      return { provider, model: pin.model };
    if (pin) return { provider, model: null };
    return { provider, model: node.model || (provider === (s.provider || 'qwen') ? s.model : null) || null };
  };
  // Review-rejection cascades can expand the initial set (including other reviews).
  const possible = new Set(pending);
  for (const id of possible) {
    const n = graph.find((node) => node.id === id);
    if (n?.type === 'review' && n.retryTarget)
      for (const downstream of affectedPlan(s.config, n.retryTarget).affected) possible.add(downstream);
  }
  return {
    pending, cached, affected: [...affected],
    possibleAdditional: [...possible].filter((id) => !pending.includes(id)),
    models: Object.fromEntries(pending.map((id) => [id, pinned(id)])),
    demo: !!s.demo,
  };
}

export function previewText(plan, names = {}) {
  if (!plan) return '';
  const display = (id) => names[id] || id;
  const list = (ids) => ids.map(display).join('、') || '无';
  return [
    '当前计划待执行 ' + plan.pending.length + ' 个节点：' + list(plan.pending),
    '复用缓存 ' + plan.cached.length + ' 个：' + list(plan.cached),
    ...(plan.possibleAdditional.length ? ['若审查拒绝，范围还可能扩大至：' + list(plan.possibleAdditional)] : []),
    ...(plan.demo ? ['离线固定示例，不发模型 HTTP 请求。']
      : ['按历史固定模型（旧记录可能未知）：' + (plan.pending.map((id) => {
        const m = plan.models[id];
        return display(id) + ' ' + m.provider + '/' + (m.model || '未知');
      }).join('；') || '无'),
      '这是当前节点计划，不是费用上限；HTTP 重试、续写或审查返工会增加尝试。']),
  ].join('\n');
}

export function requestStats(s) {
  const events = Array.isArray(s.events) ? s.events : [];
  const filter = (type) => events.filter((e) => e.type === type);
  const attempts = filter('http-attempt'), responses = filter('http-response');
  const tokens = filter('http-token-usage'), fork = filter('rerun')[0];
  const starts = filter('start'), successes = filter('done');
  const known = (field) => {
    const values = tokens.map((e) => e[field]).filter(validNumber);
    return { sum: values.reduce((a,b) => a+b, 0), samples: values.length,
      unknown: Math.max(0, attempts.length - values.length) };
  };
  const unknownEarlier = !s.demo && (s.requestMeter?.version !== 1 || !!s.requestMeter?.unknownEarlier || s.status === 'interrupted');
  const currentIds = new Set(starts.map((e) => e.agent));
  const inherited = fork && Array.isArray(fork.affected)
    ? workflowNodes(s.config).map((n) => n.id)
      .filter((id) => !fork.affected.includes(id) && !currentIds.has(id) && done(s,id))
    : [];
  return {
    started: starts.length, completed: successes.length, failed: filter('node-failed').length,
    unknownEarlier, unknownLogical: (s.requestMeter?.version !== 1 && !events.some((e) => e.type === 'start')) || unknownEarlier, attempts: attempts.length, responses: responses.length,
    successfulResponses: responses.filter((e) => e.ok === true).length,
    retryAttempts: attempts.filter((e) => e.attempt > 1).length,
    continuations: attempts.filter((e) => e.segment > 1 && e.attempt === 1).length,
    usageResponses: tokens.filter((e) => e.reported === true).length,
    noResponse: Math.max(0, attempts.length - responses.length),
    input: known('inputTokens'), output: known('outputTokens'), total: known('totalTokens'),
    inherited, cachedSkips: [...new Set(filter('skipped').map((e) => e.agent))],
  };
}

export function metricLines(s) {
  const m = requestStats(s);
  const legacyUsage = Object.values(s.usage || {});
  const recordedCalls = legacyUsage.map((row) => row?.calls).filter(validNumber);
  const recordedTotals = legacyUsage.map((row) => row?.total_tokens).filter(validNumber);
  if (!s?.id && !s?.requestMeter) return [];
  const count = (value) => m.unknownEarlier ? '历史未知；可确认 ' + value : String(value);
  const logical = (value) => m.unknownLogical ? '历史未知；可确认 ' + value : String(value);
  const fmtTokens = (entry) => entry.samples
    ? '已知合计 ' + entry.sum + '（' + entry.samples + ' 次有值，' + entry.unknown + ' 次未知）'
    : m.attempts ? '未知（' + entry.unknown + ' 次尝试暂无该字段）'
      : m.unknownEarlier ? '未知' : '尚无请求';
  return [
    '逻辑节点：' + logical(m.started) + ' 次开始 / ' + logical(m.completed) + ' 次完成 / ' + logical(m.failed) + ' 次异常退出',
    'HTTP：' + count(m.attempts) + ' 次客户端发起；' + m.responses + ' 次收到响应（2xx ' + m.successfulResponses + '）；尚无响应记录 ' + m.noResponse,
    '其中实际重试尝试 ' + m.retryAttempts + '；续写段 ' + m.continuations + '；已解析 usage 的响应 ' + m.usageResponses,
    '输入 Token：' + fmtTokens(m.input) + '；输出 Token：' + fmtTokens(m.output) + '；总 Token：' + fmtTokens(m.total),
    (s.parentId ? '本子运行独立计量，父运行不累加；当前继承且尚未重跑 ' + m.inherited.length + ' 个节点。' : '同一运行恢复后累计，缓存跳过不计新调用。') +
      ' 已记录缓存跳过 ' + m.cachedSkips.length + ' 个不同节点。',
    ...(m.unknownEarlier ? [
      '旧历史、异常进程中断或非原生适配记录可能缺失 HTTP 证据；以上次数及已知 Token 是可确认部分。',
      ...(recordedCalls.length || recordedTotals.length ? [
        '兼容 usage 记录（不是实际 HTTP 次数或账单）：calls ' +
          (recordedCalls.length ? recordedCalls.reduce((a,b) => a+b,0) : '未知') +
          '；旧归一化总 Token ' + (recordedTotals.length ? recordedTotals.reduce((a,b)=>a+b,0) : '未知'),
      ] : []),
    ] : []),
    s.demo ? '离线演示：模型 HTTP 请求为 0。' : '发起尝试不保证服务商收到或结算；缺失 usage 不代表免费，不估计实际账单。',
  ];
}

// Version selection uses positions (rather than assuming round numbers unique).
export function chooseVersionPair(list, before, after) {
  const valid = (value) => value !== '' && value != null && Number.isInteger(Number(value)) &&
    Number(value) >= 0 && Number(value) < list.length;
  return {
    before: valid(before) ? Number(before) : Math.max(0,list.length - 2),
    after: valid(after) ? Number(after) : Math.max(0,list.length - 1),
  };
}
