import { providers, envNames, isProvider, modelOptions } from './provider-catalog.mjs';
export { providers };

export const canListModels = (id) =>
  ['openai', 'anthropic', 'deepseek', 'groq', 'openrouter', 'ollama', 'lmstudio', 'custom'].includes(id);
function endpoint(id, base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw Error('请在服务端设置有效的 ' + envNames(id).base + ' 基础地址');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const allowLocal = loopback && (providers[id].local || id === 'custom');
  if (
    (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('服务端API地址必须是无账号、查询参数的HTTPS地址，本机兼容服务可用回环 HTTP 地址');
  if (/\/(chat\/completions|messages|responses)\/?$/i.test(url.pathname))
    throw Error(envNames(id).base + ' 请填写基础地址，去掉末尾的接口路径');
  return { base: url.href.replace(/\/+$/, ''), requiresKey: !allowLocal, host: url.host };
}

export const configuredModel = (provider, env) =>
  env[envNames(provider).model]?.trim() || providers[provider].model;

export function checkedModel(value, fallback = '') {
  if (value != null && typeof value !== 'string') throw Error('模型名称无效');
  const model = value?.trim() || fallback;
  if (model.length > 200 || /[\r\n\0]/.test(model)) throw Error('模型名称无效');
  return model;
}

export function providerConfig(provider, env = process.env) {
  if (!isProvider(provider)) throw Error('请选择支持的模型服务商');
  const item = providers[provider],
    names = envNames(provider);
  const raw = env[names.tokens]?.trim() || env.MAX_OUTPUT_TOKENS?.trim();
  const maxTokens = raw ? Number(raw) : undefined;
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1))
    throw Error(names.tokens + ' 或 MAX_OUTPUT_TOKENS 必须为正整数或留空');
  const config = {
    provider,
    name: item.name,
    base: env[names.base]?.trim() || item.base,
    model: configuredModel(provider, env),
    key: env[names.key]?.trim() || '',
    maxTokens,
    protocol: item.protocol,
  };
  if (provider === 'openai' && env.OPENAI_API_MODE?.trim()) {
    const mode = env.OPENAI_API_MODE.trim();
    if (!['chat', 'responses'].includes(mode)) throw Error('OPENAI_API_MODE 仅支持 chat 或 responses');
    config.protocol = mode;
  }
  return config;
}

export function publicProviders(env) {
  return Object.fromEntries(
    Object.entries(providers).map(([id, item]) => {
      const vars = envNames(id);
      const info = {
        name: item.name,
        group: item.group,
        model: item.model,
        hasKey: false,
        requiresKey: true,
        keyEnv: vars.key,
        baseEnv: vars.base,
        hint: item.hint,
        protocol: item.protocol,
        canList: canListModels(id),
      };
      try {
        const config = providerConfig(id, env);
        info.hasKey = !!config.key;
        info.model = config.model;
        info.protocol = config.protocol;
        if (!config.base) info.setup = '请先在 code/.env 设置 ' + vars.base + ' 并重启服务。';
        else {
          const { requiresKey, host } = endpoint(id, config.base);
          info.requiresKey = requiresKey;
          // Display the destination host, never a URL path, credential or query.
          info.host = host;
        }
      } catch (e) {
        info.setup = e.message;
      }
      info.models = modelOptions(id, info.model);
      return [id, info];
    })
  );
}

export function resolveConfig(data, env = process.env, { needModel = true } = {}) {
  const config = providerConfig(data.provider ?? (env.LLM_PROVIDER?.trim() || 'qwen'), env);
  const id = config.provider;
  if (config.base) {
    const { base, requiresKey } = endpoint(id, config.base);
    config.base = base;
    config.requiresKey = requiresKey;
  } else if (!data.demo) throw Error('请在 code/.env 设置 ' + envNames(id).base + ' 并重启服务');
  if (data.key != null && typeof data.key !== 'string') throw Error('API Key 格式无效');
  config.key = data.key?.trim() || config.key;
  config.model = checkedModel(data.model, config.model);
  if (!data.demo) {
    if (needModel && !config.model)
      throw Error('请填写 ' + config.name + (id === 'azure' ? ' 部署名称' : ' 模型名称'));
    if (config.requiresKey && !config.key)
      throw Error('请填写' + config.name + ' API Key，或配置 ' + envNames(id).key);
    if (config.key && !/^[\x21-\x7e]+$/.test(config.key))
      throw Error(config.name + ' API Key 含空格或无效字符');
  }
  return config;
}
