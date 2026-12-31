import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { openHistory, summarizeRun } from './history.mjs';
import { forkFromNode } from './rerun.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { workflow, callModel, demo } from './workflow.mjs';
import { providers, providerConfig, resolveConfig } from './providers.mjs';
import { defaultWorkflowConfig, validateWorkflowConfig } from './workflow-config.mjs';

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
      if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await readFile(new URL('../index.html', import.meta.url)));
        return;
      }
      if (req.method === 'GET' && (req.url === '/app.js' || req.url === '/code/app.js')) {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(await readFile(new URL('./app.js', import.meta.url)));
        return;
      }
      if (req.method === 'GET' && req.url === '/code/view-state.mjs') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(await readFile(new URL('./view-state.mjs', import.meta.url)));
        return;
      }
      if (req.method === 'GET' && req.url === '/code/custom-config.mjs') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(await readFile(new URL('./custom-config.mjs', import.meta.url)));
        return;
      }
      if (req.method === 'GET' && req.url === '/code/graph-canvas.mjs') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(await readFile(new URL('./graph-canvas.mjs', import.meta.url)));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/config') {
        json(res, 200, {
          provider: env.LLM_PROVIDER || 'qwen',
          workflow: defaultWorkflowConfig,
          customWorkflow: true,
          apiVersion: 2,
          providers: Object.fromEntries(
            Object.keys(providers).map((id) => {
              const c = providerConfig(id, env);
              return [id, { name: c.name, model: c.model, hasKey: !!c.key }];
            })
          ),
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
        const custom = config.kind === 'custom';
        const defaults = resolveConfig({ ...data, demo: custom || data.demo }, env);
        const { model, provider } = defaults;
        const byId = new Map();
        if (custom)
          for (const node of config.nodes) {
            const p = node.provider || provider;
            const resolved = resolveConfig(
              {
                demo: data.demo,
                provider: p,
                model: node.model || (p === provider ? model : undefined),
                key: p === provider ? data.key : undefined,
              },
              env
            );
            byId.set(node.id, resolved);
          }
        const executionModels = Object.fromEntries(
          [...byId].map(([id, { provider, model }]) => [id, { provider, model }])
        );
        if (selected) {
          if (
            selected.task !== data.task ||
            selected.demo !== !!data.demo ||
            selected.model !== model ||
            (selected.provider || 'qwen') !== provider
          )
            throw Error('需求、模式、服务商和模型必须与原记录相同');
          if (
            !isDeepStrictEqual(config, validateWorkflowConfig(selected.config || legacy)) ||
            (selected.executionModels && !isDeepStrictEqual(executionModels, selected.executionModels))
          )
            throw Error('流程编排或节点模型与原记录不一致，请恢复原配置或新建运行');
        }
        const initial = data.rerunNode ? forkFromNode(selected, data.rerunNode) : selected;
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
        const decorate = (state) =>
          Object.assign(state, {
            demo: !!data.demo,
            model,
            provider,
            executionModels,
            usage: structuredClone(usage),
          });
        let terminal;
        const emit = (e) => {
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
            return modelCall(a, input, { ...(byId.get(a.id) || defaults), emit: modelEvent, signal });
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
