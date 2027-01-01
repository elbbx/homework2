import { providers, isProvider } from './provider-catalog.mjs';

function authHeaders(mode, key) {
  const headers = { 'Content-Type': 'application/json' };
  if (mode === 'messages') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (mode === 'azure') headers['api-key'] = key;
  else if (key) headers.Authorization = 'Bearer ' + key;
  return headers;
}

async function modelListPage(url, options, name) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw Error(name + ' 模型列表请求失败，请检查服务地址和网络。');
  }
  if (!response.ok)
    throw Error(name + ' 模型列表 HTTP ' + response.status + '，请检查密钥或手动填写模型 ID。');
  const data = await response.json().catch(() => null);
  if (!Array.isArray(data?.data)) throw Error('此接口未返回标准模型列表，请手动填写模型 ID。');
  return data;
}

export async function listModels({ base, protocol, key, name }) {
  const endpoint = base + '/models';
  const options = {
    method: 'GET',
    headers: authHeaders(protocol, key),
    redirect: 'error',
    signal: AbortSignal.timeout(15000), // One time budget for the whole catalogue.
  };
  const ids = new Set();
  const cursors = new Set();
  let url = endpoint;
  for (;;) {
    const data = await modelListPage(url, options, name);
    for (const model of data.data) {
      const id = model?.id;
      if (typeof id === 'string' && id.length <= 200 && id.trim() && !/[\r\n]/.test(id)) ids.add(id);
    }
    // Other protocols and compatible one-page catalogues keep their previous behaviour.
    if (protocol !== 'messages' || data.has_more === false || data.has_more === undefined) break;
    if (data.has_more !== true) throw Error(name + ' 模型列表分页信息无效，请手动填写模型 ID。');
    const cursor = data.last_id;
    if (typeof cursor !== 'string' || !cursor.trim())
      throw Error(name + ' 模型列表分页缺少有效游标 last_id，请手动填写模型 ID。');
    if (cursors.has(cursor)) throw Error(name + ' 模型列表分页游标重复，请手动填写模型 ID。');
    cursors.add(cursor);
    url = endpoint + '?' + new URLSearchParams({ after_id: cursor });
  }
  return [...ids].sort().slice(0, 2000);
}

// Keep credentials in headers. The caller chooses a preset, never an arbitrary request URL.
export function modelRequest(messages, { provider, model, base, key, maxTokens, protocol }) {
  if (!isProvider(provider)) throw Error('请选择支持的模型服务商');
  const spec = providers[provider];
  const mode = protocol || spec.protocol;
  const headers = authHeaders(mode, key);
  const root = base.replace(/\/+$/, '');
  if (mode === 'messages') {
    return {
      url: root + '/messages',
      headers,
      payload: {
        model,
        system: messages[0].content,
        messages: messages.slice(1),
        max_tokens: maxTokens ?? 8192,
      },
    };
  }

  if (mode === 'responses') {
    const payload = { model, input: messages };
    if (provider !== 'perplexity') payload.store = false;
    if (maxTokens !== undefined) payload.max_output_tokens = maxTokens;
    return { url: root + '/responses', headers, payload };
  }
  // Model-specific sampling parameters are not portable to reasoning models.
  const payload = { model, messages };
  if (maxTokens !== undefined) payload[spec.budget || 'max_tokens'] = maxTokens;
  if (provider === 'qwen') {
    payload.enable_thinking = false;
    payload.temperature = 0.3;
  }
  if (
    provider === 'deepseek' &&
    ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash'].includes(model)
  )
    payload.thinking = { type: 'disabled' };
  return { url: root + '/chat/completions', headers, payload };
}
function normalizeUsage(usage) {
  if (!usage) return;
  const number = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0);
  const input =
    number(usage.prompt_tokens ?? usage.input_tokens) +
    number(usage.cache_creation_input_tokens) +
    number(usage.cache_read_input_tokens);
  const output = number(usage.completion_tokens ?? usage.output_tokens);
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: number(usage.total_tokens) || input + output,
  };
}
export function readCompletion(data, { provider, protocol }) {
  const spec = providers[provider],
    mode = protocol || spec.protocol;
  if (!data || data.error || data.base_resp?.status_code > 0)
    throw Error(spec.name + ' 返回错误，请检查模型、权限及用量。');
  let choice;
  if (mode === 'messages') {
    const parts = Array.isArray(data.content) ? data.content : [];
    const content = parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    const stop = data.stop_reason;
    const finish_reason = ['end_turn', 'stop_sequence'].includes(stop)
      ? 'stop'
      : stop === 'max_tokens'
        ? 'length'
        : 'interrupted';
    choice = { message: { content }, finish_reason };
  } else if (mode === 'responses') {
    const parts = (Array.isArray(data.output) ? data.output : [])
      .filter((x) => x.type === 'message' && x.role === 'assistant')
      .flatMap((x) => x.content || []);
    if (parts.some((x) => x.type === 'refusal')) throw Error(spec.name + ' 未返回可用产物。');
    const content = parts
      .filter((p) => p.type === 'output_text')
      .map((p) => p.text)
      .join('');
    const finish_reason =
      data.status === 'completed'
        ? 'stop'
        : data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens'
          ? 'length'
          : 'interrupted';
    choice = { message: { content }, finish_reason };
  } else {
    choice = data.choices?.[0];
    if (choice?.error || choice?.message?.refusal) throw Error(spec.name + ' 未返回可用产物。');
  }
  return { choice, usage: normalizeUsage(data.usage) };
}
