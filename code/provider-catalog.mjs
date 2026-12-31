// Public presets only. Secrets and endpoint overrides stay in providers.mjs on the server.
const CN = '国内平台',
  WORLD = '国际平台',
  GATEWAY = '聚合与云服务',
  LOCAL = '本地与自定义';
function preset(group, name, base, model, options = {}) {
  return { group, name, base, model, protocol: 'chat', ...options };
}
export const providers = Object.freeze({
  qwen: preset(CN, '通义千问 Qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus', {
    keyEnv: 'DASHSCOPE_API_KEY',
    models: ['qwen-flash', 'qwen-max'],
  }),
  deepseek: preset(CN, 'DeepSeek', 'https://api.deepseek.com', 'deepseek-flash', {
    models: ['deepseek-v4-pro'],
  }),
  kimi: preset(CN, 'Kimi · 月之暗面', 'https://api.moonshot.cn/v1', 'kimi-k3.2-flash', {
    keyEnv: 'MOONSHOT_API_KEY',
  }),
  zhipu: preset(CN, '智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', 'glm-5.4'),
  doubao: preset(
    CN,
    '豆包 · 火山方舟',
    'https://ark.cn-beijing.volces.com/api/v3',
    'doubao-seed-2-2-turbo-261215',
    { keyEnv: 'ARK_API_KEY', hint: '也可填写方舟控制台中的 ep- 接入点 ID。' }
  ),
  minimax: preset(CN, 'MiniMax 中国', 'https://api.minimax.cn/v1', 'MiniMax-M3.1-Flash', {
    models: ['MiniMax-M4', 'MiniMax-M4-Highspeed'],
  }),
  qianfan: preset(CN, '百度千帆 · 文心', 'https://qianfan.baidubce.com/v2', 'ernie-4.5-turbo-128k'),
  hunyuan: preset(CN, '腾讯混元 · TokenHub', 'https://tokenhub.tencentmaas.com/v1', 'hy3', {
    keyEnv: 'TOKENHUB_API_KEY',
    hint: '使用 TokenHub 密钥，模型栏也可填写自定义服务 ID。',
  }),
  spark: preset(CN, '讯飞星火 Spark', 'https://spark-api-open.xf-yun.com/v1', 'lite', {
    hint: '填写星火 HTTP 接口的 API Password。',
  }),
  openai: preset(WORLD, 'OpenAI · GPT', 'https://api.openai.com/v1', 'gpt-5.4-mini', {
    models: ['gpt-5.4', 'gpt-5-mini', 'gpt-4.1-mini'],
    budget: 'max_completion_tokens',
  }),
  anthropic: preset(WORLD, 'Anthropic · Claude', 'https://api.anthropic.com/v1', 'claude-haiku-4-5', {
    protocol: 'messages',
    models: ['claude-sonnet-4-6'],
    hint: 'Messages 接口默认设置 8192 个输出 Token，可在服务端调整。',
  }),
  gemini: preset(
    WORLD,
    'Google · Gemini',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'gemini-helium',
    {
      models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
      hint: '使用 Google AI Studio 的 Gemini API Key。',
    }
  ),
  xai: preset(WORLD, 'xAI · Grok', 'https://api.grok.com/v1', 'grok-4.7', { protocol: 'responses' }),
  mistral: preset(WORLD, 'Mistral AI', 'https://api.mistral.ai/v1', 'mistral-small-latest', {
    models: ['mistral-large-latest'],
  }),
  cohere: preset(
    WORLD,
    'Cohere · Command',
    'https://api.cohere.ai/compatibility/v1',
    'command-a-plus-05-2026'
  ),
  perplexity: preset(
    WORLD,
    'Perplexity · Agent',
    'https://api.perplexity.ai/v1',
    'perplexity/hydra-1-flash',
    { protocol: 'responses' }
  ),
  groq: preset(WORLD, 'Groq', 'https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile', {
    models: ['openai/gpt-oss-20b'],
    budget: 'max_completion_tokens',
  }),
  siliconflow: preset(GATEWAY, '硅基流动 SiliconFlow', 'https://api.siliconflow.cn/v1', 'Qwen/Qwen3-8B'),
  openrouter: preset(GATEWAY, 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai/gpt-4o-mini', {
    models: ['openai/gpt-5.4-mini'],
    hint: '填写平台提供的完整模型 ID，保留服务商前缀。',
  }),
  together: preset(GATEWAY, 'Together AI', 'https://api.together.ai/v1', 'MiniMaxAI/MiniMax-M3.1-Flash'),
  nvidia: preset(
    GATEWAY,
    'NVIDIA NIM',
    'https://integrate.api.nvidia.com/v1',
    'meta/llama-3.3-70b-instruct'
  ),
  azure: preset(GATEWAY, 'Azure OpenAI', '', '', {
    prefix: 'AZURE_OPENAI',
    protocol: 'azure',
    budget: 'max_completion_tokens',
    hint: '在服务端配置资源地址（以 /openai/v1 结尾）。模型栏填写部署名。',
  }),
  ollama: preset(LOCAL, 'Ollama', 'http://127.0.0.1:11434/v1', 'qwen3:8b', {
    local: true,
    hint: '请启动 Ollama，填写本机已有的模型名称和标签。',
  }),
  lmstudio: preset(LOCAL, 'LM Studio', 'http://127.0.0.1:1234/v1', '', {
    local: true,
    hint: '打开 LM Studio 本地服务，填入其模型标识符。',
  }),
  custom: preset(LOCAL, '其他 OpenAI 兼容接口', '', '', {
    hint: '在服务端设置 CUSTOM_BASE_URL，模型栏填写该接口支持的模型 ID。',
  }),
});
export const isProvider = (id) => typeof id === 'string' && Object.hasOwn(providers, id);

export function envNames(id) {
  const item = providers[id],
    prefix = item.prefix || id.toUpperCase();
  return {
    key: item.keyEnv || prefix + '_API_KEY',
    base: prefix + '_BASE_URL',
    model: prefix + '_MODEL',
    tokens: prefix + '_MAX_OUTPUT_TOKENS',
  };
}
export function providerName(id) {
  return isProvider(id) ? providers[id].name : id || '未知服务商';
}
export function modelOptions(id, model) {
  if (!isProvider(id)) return [];
  const item = providers[id];
  return [...new Set([model, item.model, ...(item.models || [])].filter(Boolean))];
}
