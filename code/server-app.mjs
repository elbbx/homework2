import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { openHistory, summarizeRun, HISTORY_LIMIT } from './history.mjs';
import { verifyCorrectionSource } from './correction-draft.mjs';
import { forkFromNode } from './rerun.mjs';
import { prepareRunModels } from './run-models.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { workflow, callModel, demo } from './workflow.mjs';
import { listModels } from './model-api.mjs';
import { canListModels, publicProviders, resolveConfig } from './providers.mjs';
import { isProvider } from './provider-catalog.mjs';
import { defaultWorkflowConfig, validateWorkflowConfig } from './workflow-config.mjs';

const assets = new Map();
function asset(path, file, type = 'text/javascript') {
  assets.set(path, { url: new URL(file, import.meta.url), type });
}
for (const path of ['/', '/index.html']) asset(path, '../index.html', 'text/html');
asset('/app.js', './app.js');
asset('/code/workbench.css', './workbench.css', 'text/css');
asset('/code/delivery.css', './delivery.css', 'text/css');
for (const file of [
  'app.js',
  'view-state.mjs',
  'artifacts.mjs',
  'delivery.mjs',
  'delivery-ui.mjs',
  'correction-draft.mjs',
  'run-metrics.mjs',
  'node-editor.mjs',
  'provider-catalog.mjs',
  'custom-config.mjs',
  'acceptance-prompts.mjs',
  'workflow-config.mjs',
  'preset-catalog.mjs',
  'graph-canvas.mjs',
])
  asset('/code/' + file, './' + file);

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512000) throw Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
}

export async function createWorkflowServer({
  storage = new URL('./data/', import.meta.url),
  env = process.env,
  modelCall = callModel,
  demoDelay = 500,
} = {}) {
  const history = await openHistory(storage);
  let busy = false,
    controller;
  const server = http.createServer(async (req, res) => {
    if (!/^((127\.0\.0\.1|localhost)(:\d+)?)$/.test(req.headers.host || '')) {
      json(res, 403, { error: '仅允许本机访问' });
      return;
    }
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      json(res, 403, { error: '不允许跨站请求' });
      return;
    }
    try {
      if (req.method === 'GET' && assets.has(req.url)) {
        const { url, type } = assets.get(req.url);
        const content = await readFile(url);
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(content);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/config') {
        json(res, 200, {
          provider: isProvider(env.LLM_PROVIDER?.trim()) ? env.LLM_PROVIDER.trim() : 'qwen',
          workflow: defaultWorkflowConfig,
          customWorkflow: true,
          apiVersion: 3,
          providers: publicProviders(env),
          busy,
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/api/history') {
        json(res, 200, history.list);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/history?summary=1') {
        json(res, 200, history.list.map(summarizeRun));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/history/')) {
        const found = history.find(req.url.slice('/api/history/'.length));
        if (!found) {
          json(res, 404, { error: '记录不存在，请刷新历史' });
          return;
        }
        json(res, 200, found);
        return;
      }
      if (req.method === 'POST' && req.url === '/api/models') {
        try {
          const { provider, key } = await body(req);
          if (!canListModels(provider)) throw Error('该平台请手动填写模型 ID。');
          const config = resolveConfig({ provider, key }, env, { needModel: false });
          const models = await listModels(config);
          json(res, 200, { models });
        } catch (e) {
          json(res, 400, { error: e instanceof SyntaxError ? '无效请求' : e.message });
        }
        return;
      }
      if (req.method === 'POST' && req.url === '/api/cancel') {
        controller?.abort(new Error('用户停止执行'));
        json(res, 200, { ok: true });
        return;
      }
      if (req.method !== 'POST' || req.url !== '/api/run') {
        json(res, 404, { error: '未找到接口' });
        return;
      }
      if (busy) {
        json(res, 409, { error: '已有流程正在运行' });
        return;
      }
      busy = true;
      try {
        const data = await body(req);
        if (typeof data.task !== 'string' || !data.task.trim() || data.task.length > 8000)
          throw Error('请输入1至8000字需求');
        if (data.demo !== undefined && typeof data.demo !== 'boolean')
          throw Error('演示模式必须为布尔值');
        if (data.resume && data.rerunNode) throw Error('不能同时恢复和重新执行节点');
        const selected = data.resume || data.rerunNode ? history.find(data.resumeId) : null;
        if ((data.resume || data.rerunNode) && !selected)
          throw Error('没有找到对应的历史记录，请重新选择');
        if (data.resume && selected.retryable === false)
          throw Error('审查已达到轮数上限，请调整配置后新建运行');
        if (data.resume && !['failed', 'cancelled', 'interrupted'].includes(selected.status))
          throw Error('请选择未完成记录进行恢复');
        const legacy = {
          parallelPlanning: false,
          reviewEnabled: false,
          maxRounds: 1,
          forceRevisionDemo: false,
          agentPrompts: {},
        };
        const config = validateWorkflowConfig(
          data.workflow ?? selected?.config ?? (selected ? legacy : defaultWorkflowConfig)
        );
        if (config.forceRevisionDemo && !data.demo) throw Error('强制修订仅用于离线演示，请关闭该选项');
        const extraKeys = data.providerKeys ?? {};
        if (
          typeof extraKeys !== 'object' ||
          Array.isArray(extraKeys) ||
          Object.entries(extraKeys).some(([id, v]) => !isProvider(id) || typeof v !== 'string')
        )
          throw Error('多服务商密钥格式无效');
        if (selected) {
          if (selected.task !== data.task || !!selected.demo !== !!data.demo)
            throw Error('需求和模式必须与原记录相同');
          if (!isDeepStrictEqual(config, validateWorkflowConfig(selected.config || legacy)))
            throw Error('流程编排与原记录不一致，请恢复原配置或新建运行');
        }
        const initial = data.rerunNode ? forkFromNode(selected, data.rerunNode) : selected;
        let correctionSource=initial?.correctionSource;
        if (data.correctionSource !== undefined) {
          if (data.resume || data.rerunNode) throw Error('修复来源只能在新建独立运行时提交。');
          const original=history.find(data.correctionSource?.sourceRunId);
          if (!original) throw Error('修复草稿原历史不存在；请保存原始证据后重新确认来源。');
          if (history.list.length>=HISTORY_LIMIT && history.list.at(-1)?.id===original.id)
            throw Error('原运行已位于历史保留上限末尾；新增会淘汰原记录。请先保存原包和验收报告、处理历史。');
          correctionSource=await verifyCorrectionSource(original,data.correctionSource,data.task);
        }
        const routes = prepareRunModels({ data, env, config, initial, extraKeys });
        const { provider, model, executionModels } = routes;
        const current = new AbortController();
        controller = current;
        const signal = current.signal;
        res.on('close', () => {
          if (!res.writableEnded) current.abort(new Error('客户端连接已断开'));
        });
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        const usage = structuredClone(initial?.usage || {});
        const requestMeter = {
          version: 1,
          unknownEarlier: !data.demo && (
            modelCall !== callModel ||
            (!data.rerunNode && !!initial &&
              (initial.requestMeter?.version !== 1 || initial.requestMeter.unknownEarlier || initial.status === 'interrupted'))
          ),
        };
        const decorate = (state) =>
          Object.assign(state, {
            demo: !!data.demo,
            model,
            provider,
            executionModels,
            usage: structuredClone(usage),
            requestMeter: { ...requestMeter },
            ...(correctionSource ? {correctionSource} : {}),
          });
        let terminal;
        const emit = (e) => {
          // Rework can reopen nodes that were complete on entry. Check the new
          // pending set before *any* model call in that revision batch.
          if (e.type === 'loop') routes.preflight(e.state || e.progress);
          if (e.type === 'usage') {
            const previous = usage[e.agent] || {};
            usage[e.agent] = {
              prompt_tokens: (previous.prompt_tokens || 0) + (e.usage.prompt_tokens || 0),
              completion_tokens: (previous.completion_tokens || 0) + (e.usage.completion_tokens || 0),
              total_tokens: (previous.total_tokens || 0) + (e.usage.total_tokens || 0),
              calls: (previous.calls || 0) + 1,
            };
          }
          if (e.state) decorate(e.state);
          if (e.progress) e.progress.usage = structuredClone(usage);
          if (['completed', 'failed', 'cancelled'].includes(e.type)) {
            terminal = e;
            return;
          }
          if (!res.destroyed) res.write(JSON.stringify(e) + '\n');
        };
        emit.compact = data.stream !== 'full';
        const last = await workflow({
          task: data.task,
          initial,
          config,
          signal,
          emit,
          checkpoint: async (state) => {
            decorate(state);
            await history.save(state);
          },
          call: async (a, input, modelEvent) => {
            if (data.demo) {
              await delay(demoDelay, undefined, { signal });
              return demo(a, input);
            }
            return modelCall(a, input, { ...routes.forNode(a.id), emit: modelEvent, signal });
          },
        });
        decorate(last);
        await history.save(last);
        if (!res.destroyed) res.end(JSON.stringify(terminal) + '\n');
      } catch (e) {
        if (!res.headersSent) json(res, 400, { error: e.message });
        else if (!res.destroyed) res.end(JSON.stringify({ type: 'error', error: e.message }) + '\n');
      } finally {
        busy = false;
        controller = null;
      }
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: e.message });
      else res.end();
    }
  });
  return server;
}
