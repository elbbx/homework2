import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig, providerConfig, publicProviders } from './providers.mjs';
import { listModels, modelRequest, readCompletion } from './model-api.mjs';
import { callModel, agents } from './workflow.mjs';

test('服务商预设、鉴权和各类请求格式', () => {
  const env = {
    AZURE_OPENAI_BASE_URL: 'https://example.invalid/openai/v1',
    CUSTOM_BASE_URL: 'http://localhost:8000/v1',
    OPENAI_API_KEY: 'private-test',
    MAX_OUTPUT_TOKENS: '300',
  };
  const options = publicProviders(env);
  assert.equal(Object.keys(options).length, 25);
  assert.ok(!JSON.stringify(options).includes('private-test'));
  const messages = [
    { role: 'system', content: 'instruction' },
    { role: 'user', content: 'question' },
  ];
  for (const [provider, info] of Object.entries(options)) {
    const config = resolveConfig(
      { provider, model: info.model || 'test-model', key: info.requiresKey ? 'secret' : '' },
      env
    );
    const { url, headers, payload } = modelRequest(messages, config);
    assert.equal(payload.model, config.model);
    assert.equal(JSON.stringify(payload).includes('secret'), false);
    if (provider === 'anthropic') {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(headers['x-api-key'], 'secret');
      assert.equal(payload.system, 'instruction');
      assert.deepEqual(payload.messages, messages.slice(1));
    } else if (provider === 'azure') assert.equal(headers['api-key'], 'secret');
    else assert.equal(headers.Authorization, info.requiresKey ? 'Bearer secret' : undefined);
    if (info.protocol === 'responses') assert.deepEqual(payload.input, messages);
    if (['chat', 'azure'].includes(info.protocol)) assert.equal(url, config.base + '/chat/completions');
    if (provider === 'openai') assert.equal(payload.max_completion_tokens, 300);
  }
  assert.throws(() => resolveConfig({ provider: 'anthropic' }, env), /ANTHROPIC_API_KEY/);
  assert.throws(
    () =>
      resolveConfig(
        { provider: 'custom', model: 'test' },
        { CUSTOM_BASE_URL: 'http://example.invalid/v1' }
      ),
    /HTTPS/
  );
  assert.throws(() => resolveConfig({ provider: 'azure' }, {}), /AZURE_OPENAI_BASE_URL/);
});

test('OpenAI Responses 和 Claude Messages 解析文本、用量和截断信号', () => {
  const config = resolveConfig(
    { provider: 'openai', key: 'dummy' },
    { OPENAI_API_MODE: 'responses', OPENAI_MAX_OUTPUT_TOKENS: '400' }
  );
  const { url, payload } = modelRequest([], config);
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(payload.max_output_tokens, 400);
  const result = readCompletion(
    {
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    },
    config
  );
  assert.equal(result.choice.message.content, 'ok');
  assert.equal(result.choice.finish_reason, 'stop');
  const claude = readCompletion(
    {
      content: [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'part' },
      ],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 4, output_tokens: 3 },
    },
    { provider: 'anthropic' }
  );
  assert.equal(claude.choice.message.content, 'part');
  assert.equal(claude.choice.finish_reason, 'length');
  assert.equal(claude.usage.total_tokens, 7);
});

test('本地服务可以免密查询可用模型，无需先指定模型', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1234/v1/models');
    assert.equal(options.headers.Authorization, undefined);
    return Response.json({ data: [{ id: 'abc' }, { id: 'abc' }, { other: true }] });
  });
  assert.deepEqual(await listModels(resolveConfig({ provider: 'lmstudio' }, {}, { needModel: false })), [
    'abc',
  ]);
});

test('两家服务商各自选择模型、地址和密钥', () => {
  const env = { DASHSCOPE_API_KEY: 'qwen-test', DEEPSEEK_API_KEY: 'deepseek-test' };
  assert.equal(resolveConfig({ provider: 'qwen' }, env).key, 'qwen-test');
  const d = resolveConfig({ provider: 'deepseek' }, env);
  assert.equal(d.key, 'deepseek-test');
  assert.equal(d.model, 'deepseek-flash');
  assert.equal(providerConfig('deepseek', { DEEPSEEK_MODEL: 'deepseek-chat' }).model, 'deepseek-chat');
  assert.equal(d.base, 'https://api.deepseek.com');
  assert.equal(
    resolveConfig({ provider: 'deepseek', key: ' override ', model: 'custom-model' }, env).key,
    'override'
  );
  assert.equal(providerConfig('qwen', {}).model, 'qwen-plus');
  assert.equal(providerConfig('qwen', {}).maxTokens, undefined);
  assert.equal(providerConfig('qwen', { MAX_OUTPUT_TOKENS: '  ' }).maxTokens, undefined);
  assert.equal(providerConfig('deepseek', { MAX_OUTPUT_TOKENS: '12000' }).maxTokens, 12000);
  assert.throws(() => providerConfig('qwen', { MAX_OUTPUT_TOKENS: 'invalid' }), /MAX_OUTPUT_TOKENS/);
});
test('DeepSeek缺少密钥时不会回退使用千问密钥，非法配置被拒绝', () => {
  const env = { DASHSCOPE_API_KEY: 'qwen-only' };
  assert.throws(() => resolveConfig({ provider: 'deepseek' }, env), /DeepSeek API Key/);
  assert.throws(() => resolveConfig({ provider: 'other' }, env), /请选择/);
  assert.throws(
    () =>
      resolveConfig({ provider: 'qwen' }, { ...env, QWEN_BASE_URL: 'https://test.invalid/?key=secret' }),
    /HTTPS地址/
  );
  assert.equal(resolveConfig({ provider: 'deepseek', demo: true }, env).key, '');
});
for (const provider of ['qwen', 'deepseek'])
  test(`${provider} 请求协议与产物交接`, async (t) => {
    const config = resolveConfig({ provider, key: 'test-key' }, {});
    let request;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      request = { url, ...options };
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '模拟产物' }, finish_reason: 'stop' }],
          usage: { total_tokens: 12 },
        }),
        { status: 200 }
      );
    });
    const events = [];
    const output = await callModel(agents[0], '上游输入', { ...config, emit: (e) => events.push(e) });
    assert.equal(output, '模拟产物');
    assert.equal(request.url, config.base + '/chat/completions');
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, config.model);
    assert.equal(payload.messages[1].content, '上游输入');
    assert.equal(request.headers.Authorization, 'Bearer test-key');
    assert.equal(Object.hasOwn(payload, 'max_tokens'), false);
    assert.equal(Object.hasOwn(payload, 'enable_thinking'), provider === 'qwen');
    assert.equal(events.find((event) => event.type === 'usage').usage.total_tokens, 12);
  });
test('鉴权失败不会重复请求，也不会泄漏密钥', async (t) => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return new Response('unauthorized', { status: 401 });
  });
  await assert.rejects(
    callModel(agents[0], 'input', {
      key: 'secret-test',
      provider: 'deepseek',
      base: 'https://api.deepseek.com',
      model: 'deepseek-chat',
    }),
    (e) => e.message.includes('DeepSeek接口 HTTP 401') && !e.message.includes('secret-test')
  );
  assert.equal(count, 1);
});
test('长输出自动续写后才返回完整产物，保留上下文并累计各段用量', async (t) => {
  const bodies = [],
    events = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    bodies.push(JSON.parse(options.body));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: { content: bodies.length === 1 ? '```python\nprint(' : '1)\n```' },
            finish_reason: bodies.length === 1 ? 'length' : 'stop',
          },
        ],
        usage: { total_tokens: 10 },
      }),
      { status: 200 }
    );
  });
  const result = await callModel(agents[2], 'input', {
    key: 'test',
    model: 'test',
    base: 'https://test.invalid',
    emit: (e) => events.push(e),
  });
  assert.equal(result, '```python\nprint(1)\n```');
  assert.equal(bodies.length, 2);
  assert.equal(Object.hasOwn(bodies[0], 'max_tokens'), false);
  assert.equal(Object.hasOwn(bodies[1], 'max_tokens'), false);
  assert.equal(bodies[1].messages[2].content, '```python\nprint(');
  assert.equal(events.filter((e) => e.type === 'continuation').length, 1);
  assert.equal(
    events.filter((e) => e.type === 'usage').reduce((n, e) => n + e.usage.total_tokens, 0),
    20
  );
});
test('连续截断最多续写两次，不能把不完整代码当成成功', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }),
      { status: 200 }
    );
  });
  await assert.rejects(
    callModel(agents[2], 'input', { key: 'test', model: 'test', base: 'https://test.invalid' }),
    /两次自动续写后仍未完成/
  );
  assert.equal(calls, 3);
});
test('截断的审查JSON直接失败，不拼接出伪批准', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"approved":' }, finish_reason: 'length' }] }),
      { status: 200 }
    );
  });
  await assert.rejects(
    callModel({ ...agents[1], id: 'review' }, 'input', {
      key: 'test',
      model: 'test',
      base: 'https://test.invalid',
    }),
    /审查JSON达到输出上限/
  );
  assert.equal(calls, 1);
});
test('只有显式设置时才发送max_tokens，且不附加程序硬编码上限', async (t) => {
  let payload;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    payload = JSON.parse(options.body);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
      { status: 200 }
    );
  });
  await callModel(agents[0], 'input', {
    key: 'test',
    model: 'test',
    base: 'https://test.invalid',
    maxTokens: 65536,
  });
  assert.equal(payload.max_tokens, 65536);
  await assert.rejects(
    callModel(agents[0], 'input', {
      key: 'test',
      model: 'test',
      base: 'https://test.invalid',
      maxTokens: 0,
    }),
    /正整数/
  );
});
test('真实请求体不向当前节点重复传输其他节点的配置', async (t) => {
  let payload;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    payload = JSON.parse(opts.body);
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  const input = {
    nodeId: 'requirements',
    task: '测试',
    upstream: {},
    config: { agentPrompts: { code: '其他节点的指令' } },
  };
  await callModel(agents[0], JSON.stringify(input), {
    base: 'https://test.invalid',
    key: 'test',
    model: 'test',
  });
  const sent = JSON.parse(payload.messages[1].content);
  assert.equal(sent.task, '测试');
  assert.equal(sent.config, undefined);
  assert.ok(!JSON.stringify(payload).includes('其他节点的指令'));
});
test('非正常结束的部分文本不能交给下游', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: '一半的代码' }, finish_reason: 'interrupted' }] })
  );
  await assert.rejects(
    callModel(agents[2], 'input', { key: 'test', model: 'test', base: 'https://test.invalid' }),
    /未正常完成/
  );
});
