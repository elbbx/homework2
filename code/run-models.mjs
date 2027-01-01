// History pins public identities. Endpoints and credentials are resolved only on
// this request, and only for providers whose nodes still need to run.
import { envNames, isProvider } from './provider-catalog.mjs';
import { checkedModel, configuredModel, resolveConfig } from './providers.mjs';

export function prepareRunModels({ data, env, config, initial, extraKeys }) {
  const ambient = env.LLM_PROVIDER?.trim() || 'qwen';
  // Old records predate multi-provider support and used Qwen.
  const historicalProvider = initial && (initial.provider || 'qwen');
  const provider = data.provider ?? (historicalProvider || ambient);
  if (!isProvider(provider)) throw Error('请选择支持的模型服务商');
  const requested = checkedModel(data.model);
  const historical = initial?.model == null ? undefined : checkedModel(initial.model);
  if (initial && (provider !== historicalProvider ||
      (requested && historical !== undefined && requested !== historical)))
    throw Error('服务商和模型必须与原记录相同；如需更换请复制为新流程');
  if (data.key != null && typeof data.key !== 'string') throw Error('API Key 格式无效');
  const model = initial ? historical ?? requested : checkedModel(requested, configuredModel(provider, env));
  const primary = { provider, model };
  const custom = config.kind === 'custom';
  const nodes = custom ? config.nodes : [
    'requirements', 'design', ...(config.parallelPlanning ? ['testplan'] : []),
    'code', ...(config.reviewEnabled ? ['review'] : []),
  ].map((id) => ({ id }));

  function identity(node) {
    const p = node.provider || provider;
    const saved = initial?.executionModels?.[node.id];
    if (saved) {
      // A corrupt or contradictory record must not redirect a provider's key.
      if (saved.provider !== p || typeof saved.model !== 'string' ||
          (node.model && node.model !== saved.model)) return undefined;
      return { provider: p, model: checkedModel(saved.model) };
    }
    if (node.model) return { provider: p, model: checkedModel(node.model) };
    if (p === provider) return primary;
    // A legacy cross-provider node without a recorded/explicit model has no
    // reconstructible identity. Don't label its old output with today's default.
    if (initial) return undefined;
    return { provider: p, model: checkedModel(undefined, configuredModel(p, env)) };
  }

  const executionModels = {};
  if (custom) for (const node of nodes) {
    const pin = identity(node);
    if (pin) executionModels[node.id] = pin;
  }
  const resolved = new Map();
  function forNode(id) {
    const cacheKey = custom ? id : null;
    if (resolved.has(cacheKey)) return resolved.get(cacheKey);
    const pin = custom ? executionModels[id] : primary;
    if (!pin && data.demo) return; // offline mode makes no model call
    try {
      if (!pin || (initial && !pin.model && !data.demo))
        throw Error('旧记录没有可确认的节点 ' + id + ' 执行模型；请复制为新流程并明确选择模型');
      // A bare request key is scoped to the nominated primary provider. If the
      // server's default changed, require a provider-tagged key or its own env key.
      const scoped = data.provider != null || ambient === provider || !initial;
      if (pin.provider === provider && !scoped && data.key?.trim() &&
          !extraKeys[provider]?.trim() && !env[envNames(provider).key]?.trim())
        throw Error('默认服务商已变更，无法确认临时密钥归属；请明确指定原服务商或使用 providerKeys');
      const key = (pin.provider === provider && scoped ? data.key?.trim() : '') || extraKeys[pin.provider];
      const options = resolveConfig({ ...pin, key, demo: data.demo }, env);
      resolved.set(cacheKey, options);
      return options;
    } catch (e) {
      e.agent = id;
      throw e;
    }
  }

  function preflight(state) {
    for (const { id } of nodes) {
      const entry = state?.nodeStates?.[id];
      // The built-in executor upgrades legacy output-only checkpoints on load.
      const done = entry ? entry.status === 'done' &&
        (custom || !['code', 'review'].includes(id) || entry.round === (state.round || 1))
        : !custom && Object.hasOwn(state?.outputs || {}, id);
      if (!done) forNode(id);
    }
  }
  preflight(initial);
  return { provider, model, executionModels, forNode, preflight };
}
