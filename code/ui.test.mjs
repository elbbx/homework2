// Runs the actual frontend logic against a lightweight in-memory DOM, not a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as nodeEditor from './node-editor.mjs';
import * as artifacts from './artifacts.mjs';
import * as deliveryUI from './delivery-ui.mjs';
import * as viewState from './view-state.mjs';
import * as customTools from './custom-config.mjs';
import * as canvasTools from './graph-canvas.mjs';
import * as presetCatalog from './preset-catalog.mjs';
import { workflow, demo } from './workflow.mjs';
import { publicProviders } from './providers.mjs';
import { defaultWorkflowConfig } from './workflow-config.mjs';
class Element {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.textContent = '';
    const classes = new Set();
    this.classList = {
      toggle: (key, on) => {
        if (on ?? !classes.has(key)) classes.add(key);
        else classes.delete(key);
      },
    };
  }
  setAttribute(key, value) {
    this[key] = value;
  }
  append(...items) {
    this.children.push(...items);
  }
  replaceChildren(...items) {
    this.children = [...items];
  }
  add(item) {
    this.children.push(item);
  }
  querySelectorAll(selector) {
    const tags = selector.split(',');
    return this.children.flatMap((c) =>
      c instanceof Element
        ? [...(tags.includes(c.tagName) ? [c] : []), ...c.querySelectorAll(selector)]
        : []
    );
  }
  click() {
    return this.onclick?.();
  }
}
async function page(histories = [], settings = {}) {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8'),
    source = await readFile(new URL('./app.js', import.meta.url), 'utf8');
  const ids = new Map();
  for (const match of html.matchAll(/<([a-z]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const e = new Element(match[1]);
    e.value = match[2].match(/\bvalue="([^"]*)"/)?.[1] || '';
    e.checked = /\bchecked\b/.test(match[2]);
    ids.set(match[3], e);
  }
  // Existing UI regression scenarios exercise the saved legacy draft. New
  // first-visit tests deliberately omit it to check the changed default.
  const storage = new Map(settings.freshDraft ? [] : [[
    'se-flow-workflow-config-v1', JSON.stringify(settings.savedDraft || defaultWorkflowConfig),
  ]]), requests = [];
  const document = {
    getElementById: (id) => ids.get(id) || null,
    head: new Element('head'),
    createElement: (t) => {
      const e = new Element(t);
      e.ownerDocument = document;
      return e;
    },
    createTextNode: (t) => ({ textContent: t }),
  };
  document.createElementNS = (ns, t) => document.createElement(t);
  for (const e of ids.values()) e.ownerDocument = document;
  const fetch = async (url, options) => {
    if (url === '/api/config')
      return Response.json({
        customWorkflow: true,
        apiVersion: 3,
        workflow: defaultWorkflowConfig,
        provider: 'qwen',
        providers: publicProviders(settings.env || {}),
        busy: !!settings.busy,
      });
    if (url === '/api/history?summary=1') return Response.json(histories);
    if (url.startsWith('/api/history/')) {
      const entry = histories.find((h) => h.id === decodeURIComponent(url.slice('/api/history/'.length)));
      return entry ? Response.json(entry) : Response.json({}, { status: 404 });
    }
    if (url === '/api/run') {
      const data = JSON.parse(options.body);
      requests.push(data);
      const events = [];
      await workflow({
        task: data.task,
        config: data.workflow,
        call: async (a, input) => demo(a, input),
        emit: (e) => events.push(e),
      });
      return new Response(events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    }
    throw Error('Unexpected request ' + url);
  };
  const context = vm.createContext({
    document,
    fetch,
    Response,
    TextDecoder,
    structuredClone,
    console,
    URL,
    Blob,
    setTimeout: settings.manualTimers ? (() => { settings.scheduled = (settings.scheduled || 0) + 1; return 1; }) : setTimeout,
    clearTimeout: settings.manualTimers ? (() => { settings.cleared = (settings.cleared || 0) + 1; }) : clearTimeout,
    Option: class extends Element {
      constructor(text, value) {
        super('option');
        this.textContent = text;
        this.value = value;
      }
    },
    location: { protocol: 'http:' },
    navigator: { clipboard: { writeText: async () => {} } },
    alert: (message) => {
      throw Error(message);
    },
    localStorage: { getItem: (k) => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    __load: async (path) =>
      path.includes('preset-catalog')
        ? presetCatalog
        : path.includes('delivery-ui')
        ? deliveryUI
        : path.includes('node-editor')
        ? nodeEditor
        : path.includes('artifacts')
          ? artifacts
          : path.includes('view-state')
            ? viewState
            : path.includes('graph-canvas')
              ? canvasTools
              : customTools,
  });
  const script = source.replace(/await import\(([^)]+)\)/g, 'await __load($1)');
  const api = await vm.runInContext(
    '(async()=>{' + script + '\nreturn {readConfig,run,getState:()=>state,refresh:typeof refreshObservedRun==="function"?refreshObservedRun:undefined};})()',
    context
  );
  await new Promise(setImmediate);
  return { ids, storage, requests, api };
}
test('切换服务商清空临时密钥，额外节点按服务商独立提交密钥', async () => {
  const { ids, storage, requests, api } = await page(),
    get = (id) => ids.get(id);
  get('key').value = 'previous-test';
  get('provider').value = 'openai';
  get('provider').onchange();
  assert.equal(get('key').value, '');
  assert.equal(get('model').value, publicProviders({}).openai.model);
  get('key').value = 'private-global';
  get('workflow-kind').value = 'custom';
  get('workflow-kind').onchange();
  const select = get('custom-nodes').querySelectorAll('select')[0];
  select.value = 'anthropic';
  select.onchange();
  get('provider-keys').querySelectorAll('input')[0].value = 'private-claude';
  get('task').value = '测试';
  await api.run();
  assert.equal(requests[0].key, 'private-global');
  assert.deepEqual(requests[0].providerKeys, { anthropic: 'private-claude' });
  assert.ok(![...storage.values()].join().includes('private-'));
});
test('自定义编辑器添加、编辑、删除和保存配置，不保存API Key', async () => {
  const p = await page();
  p.ids.get('workflow-kind').value = 'custom';
  p.ids.get('workflow-kind').onchange();
  assert.equal(p.api.readConfig().nodes.length, 3);
  p.ids.get('add-node').click();
  assert.equal(p.api.readConfig().nodes.length, 4);
  const cards = p.ids.get('custom-nodes').children.filter((e) => e.className === 'custom-card');
  const fields = cards.at(-1).querySelectorAll('input');
  fields[0].value = '总结节点';
  fields[0].oninput();
  assert.equal(p.api.readConfig().nodes.at(-1).name, '总结节点');
  const selected = fields.find((e) => e.type === 'checkbox' && e.checked);
  selected.checked = false;
  selected.onchange();
  assert.equal(p.api.readConfig().nodes.at(-1).dependsOn.length, 0);
  p.ids.get('key').value = 'private-ui-key';
  p.ids.get('save-config').click();
  assert.ok(![...p.storage.values()].join().includes('private-ui-key'));
  cards.at(-1).querySelectorAll('button')[0].click();
  assert.equal(p.api.readConfig().nodes.length, 3);
});
test('前端将编辑后的自定义配置提交执行，画布结果包含新增节点', async () => {
  const p = await page();
  p.ids.get('workflow-kind').value = 'custom';
  p.ids.get('workflow-kind').onchange();
  p.ids.get('add-node').click();
  p.ids.get('task').value = '验证自定义流程';
  p.ids.get('demo').checked = true;
  p.ids.get('demo').onchange();
  await p.api.run();
  assert.equal(p.requests[0].workflow.kind, 'custom');
  assert.equal(p.requests[0].workflow.nodes.length, 4);
  assert.equal(p.api.getState().status, 'completed');
  assert.ok(p.api.getState().outputs.step1);
});
test('画布拖动保存位置，点击端口建立实际依赖并拒绝成环', async () => {
  const p = await page();
  p.ids.get('workflow-kind').value = 'custom';
  p.ids.get('workflow-kind').onchange();
  let viewport = p.ids
    .get('flow')
    .querySelectorAll('div')
    .find((e) => e.className === 'graph-viewport');
  let card = p.ids
    .get('flow')
    .querySelectorAll('div')
    .find((e) => e.dataset.node === 'requirements');
  card.children[0].onpointerdown({ clientX: 0, clientY: 0, pointerId: 1, preventDefault() {} });
  viewport.onpointermove({ clientX: 70, clientY: 50 });
  viewport.onpointerup({});
  assert.equal(p.api.readConfig().nodes[0].position.x, 125);
  assert.equal(p.api.readConfig().nodes[0].position.y, 115);
  viewport = p.ids
    .get('flow')
    .querySelectorAll('div')
    .find((e) => e.className === 'graph-viewport');
  viewport.getBoundingClientRect = () => ({ left: 0, top: 0 });
  viewport.scrollLeft = 0;
  viewport.scrollTop = 0;
  card = p.ids
    .get('flow')
    .querySelectorAll('div')
    .find((e) => e.dataset.node === 'requirements');
  card.children[3].onpointerdown({ pointerId: 2, preventDefault() {}, stopPropagation() {} });
  viewport.onpointerup({ clientX: 635, clientY: 120 });
  assert.ok(p.api.readConfig().nodes[2].dependsOn.includes('requirements'));
  const cfg = customTools.customTemplate();
  const connected = canvasTools.connectNodes(cfg, 'requirements', 'code');
  assert.ok(connected.nodes[2].dependsOn.includes('requirements'));
  assert.throws(() => canvasTools.connectNodes(cfg, 'code', 'requirements'), /循环/);
});
test('画布解除连线与坐标可通过配置导入导出保留', () => {
  const c = canvasTools.autoLayout(customTools.customTemplate());
  const d = canvasTools.disconnectNodes(c, 'design', 'code');
  assert.equal(d.nodes[2].dependsOn.length, 0);
  assert.deepEqual(
    customTools.validateCustomConfig(JSON.parse(JSON.stringify(d))).nodes[0].position,
    c.nodes[0].position
  );
});
test('内置运行后能进入自定义画布，改动后保存独立草稿并支持撤销和重做', async () => {
  const p = await page();
  const get = (id) => p.ids.get(id);
  get('task').value = '示例';
  get('demo').checked = true;
  await p.api.run();
  assert.equal(p.api.getState().status, 'completed');
  get('workflow-kind').value = 'custom';
  get('workflow-kind').onchange();
  assert.ok(
    get('flow')
      .querySelectorAll('div')
      .some((e) => e.className === 'graph-viewport')
  );
  await p.api.run();
  const first = p.api.getState();
  get('add-node').click();
  assert.equal(p.api.readConfig().nodes.length, 4);
  assert.equal(first.config.nodes.length, 3);
  assert.equal(get('edit-copy').disabled, true);
  get('undo').click();
  assert.equal(p.api.readConfig().nodes.length, 3);
  get('redo').click();
  assert.equal(p.api.readConfig().nodes.length, 4);
  const saved = JSON.parse([...p.storage.values()][0]);
  assert.equal(saved.nodes.length, 4);
});
test('无效草稿不会被旧画布覆盖，修正后恢复操作', async () => {
  const p = await page();
  const get = (id) => p.ids.get(id);
  get('workflow-kind').value = 'custom';
  get('workflow-kind').onchange();
  const input = get('custom-nodes').querySelectorAll('textarea')[0];
  input.value = '';
  input.oninput();
  assert.equal(get('run').disabled, true);
  assert.equal(get('flow').querySelectorAll('button').length, 0);
  input.value = '改好';
  input.oninput();
  assert.equal(get('run').disabled, false);
  get('workflow-kind').value = 'preset';
  get('workflow-kind').onchange();
  get('max-rounds').value = '4';
  get('max-rounds').onchange();
  assert.equal(get('run').disabled, true);
  get('max-rounds').value = '2';
  get('max-rounds').onchange();
  assert.equal(get('run').disabled, false);
});
test('超限失败禁用恢复，审查页仍可定位编码文件', async () => {
  const p = await page();
  const get = (id) => p.ids.get(id);
  get('demo').checked = true;
  get('task').value = '测试';
  get('force-revision').checked = true;
  get('max-rounds').value = '1';
  await p.api.run();
  assert.equal(p.api.getState().status, 'failed');
  assert.equal(get('resume').disabled, true);
  get('output-tabs')
    .children.find((b) => b.dataset.tab === 'review')
    .click();
  assert.equal(get('download').disabled, false);
});
test('版本比较、报告和下载只使用相应轮次，旧记录剔除过期审查', () => {
  const s = {
    id: 'test',
    round: 2,
    status: 'failed',
    config: { reviewEnabled: true },
    nodeStates: { code: { round: 2, status: 'done' }, review: { round: 1, status: 'done' } },
    outputs: { code: 'new', review: 'old' },
    iterations: [
      { round: 1, code: 'old' },
      { round: 2, code: 'new' },
    ],
  };
  assert.deepEqual(artifacts.currentOutputs(s), { code: 'new' });
  const text = artifacts.report(s, ['code', 'review'], { code: '编码', review: '审查' }, 'stats');
  assert.match(text, /审查 · 第 2 轮\s+本轮未完成/);
  assert.ok(!text.includes('old'));
  const [a, b] = artifacts.versions(s, 'code');
  assert.match(artifacts.changes(a.text, b.text), /- old\n\+ new/);
});
test('多代码块保留文件名、重复名自动区分，ZIP 可读取中央目录', async () => {
  const files = artifacts.codeFiles(
    {
      outputs: {
        code: 'main.py\n```python\nprint(123)\n```\n```python main.py\nprint(2)\n```\n```js demo.js\ntest()\n```',
        review: 'ok',
      },
    },
    'review'
  );
  assert.deepEqual(
    files.map((f) => f.name),
    ['main.py', 'generated-2.py', 'demo.js']
  );
  const zip = Buffer.from(await artifacts.zipFiles(files).arrayBuffer());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), 3);
  const offset = zip.readUInt32LE(zip.length - 6);
  assert.equal(zip.readUInt32LE(offset), 0x02014b50);
});
test('执行时间轴区分并行节点和失败节点', () => {
  const e = (type, agent, ms) => ({ type, agent, time: new Date(ms).toISOString() });
  const rows = artifacts.executionTimeline([
    e('start', 'a', 0),
    e('start', 'b', 1),
    e('node-failed', 'b', 2),
    e('done', 'a', 3),
  ]);
  assert.deepEqual(
    rows.map((r) => [r.id, r.start, r.end, r.failed]),
    [
      ['a', 0, 3, false],
      ['b', 1, 2, true],
    ]
  );
});
test('双审查模板在离线模式合并两份意见，生成第二版并同时通过', async () => {
  const p = await page();
  const get = (id) => p.ids.get(id);
  get('task').value = '审查测试';
  get('demo').checked = true;
  get('dual-config').click();
  await p.api.run();
  const state = p.api.getState();
  assert.equal(state.status, 'completed');
  assert.deepEqual(Object.keys(state.feedback), []);
  assert.equal(state.attempts.code, 2);
  assert.equal(state.attempts.requirements, 1);
  assert.equal(state.events.filter((e) => e.type === 'branch' && !e.approved).length, 2);
  assert.equal(state.events.filter((e) => e.type === 'branch' && e.approved).length, 2);
  get('output-tabs')
    .children.find((b) => b.dataset.tab === '@diff')
    .click();
  assert.match(get('version-note').textContent, /第 1 轮.*第 2 轮/);
});

async function historyFixture(failed = false) {
  const config = { parallelPlanning: false, reviewEnabled: false, maxRounds: 1 };
  const state = await workflow({
    task: failed ? '中断的记录' : '有效的记录',
    config,
    call: async (a, input) => {
      if (failed && a.id === 'design') throw Error('临时中断');
      return demo(a, input);
    },
  });
  return { ...state, demo: true, provider: 'qwen', model: 'old-qwen' };
}
test('暂时无效的自定义草稿可浏览有效和未完成历史，返回原始输入、节点和撤销重做', async () => {
  const finished = await historyFixture(), failed = await historyFixture(true);
  const p = await page([finished, failed]);
  const get = (id) => p.ids.get(id);
  const name = () => get('custom-nodes').children.find((el) => el.dataset.id === 'code')
    .querySelectorAll('input')[0];
  get('task').value = '我的未完成输入';
  get('demo').checked = true;
  get('provider').value = 'anthropic';
  get('provider').onchange();
  get('model').value = 'draft-model';
  get('key').value = 'synthetic-draft-key';
  get('dual-config').click();
  get('node-picker').value = 'code';
  get('node-picker').onchange();
  name().value = '编码草稿'; name().oninput();
  name().value = ''; name().oninput();
  // A single ongoing field edit can merge multiple keystrokes. The undo stack
  // must still restore the preceding valid input and redo the unfinished value.
  assert.equal(get('run').disabled, true);
  get('history').value = finished.id;
  await get('history').onchange();
  assert.equal(p.api.getState().id, finished.id, get('config-message').textContent);
  assert.equal(get('export').disabled, false);
  assert.equal(get('return-draft').disabled, false);
  get('history').value = failed.id;
  await get('history').onchange();
  assert.equal(p.api.getState().id, failed.id);
  assert.equal(get('resume').disabled, false);
  get('output-tabs').children.find((b) => b.dataset.tab === '@timeline').click();
  get('return-draft').click();
  assert.equal(get('task').value, '我的未完成输入');
  assert.equal(get('provider').value, 'anthropic');
  assert.equal(get('model').value, 'draft-model');
  assert.equal(get('key').value, ''); // scope changes never restore API keys
  assert.equal(get('workflow-kind').value, 'custom');
  assert.equal(get('node-picker').value, 'code');
  assert.equal(name().value, '');
  assert.equal(get('run').disabled, true);
  assert.match(get('graph-context').textContent, /当前为编辑草稿/);
  assert.equal(get('history').value, '');
  assert.equal(get('undo').disabled, false);
  get('undo').click();
  assert.equal(name().value, '编码实现');
  assert.equal(get('run').disabled, false);
  get('redo').click();
  assert.equal(name().value, '');
  assert.equal(get('run').disabled, true);
  name().value = '修复草稿'; name().oninput();
  assert.equal(get('run').disabled, false);
  assert.equal(p.api.readConfig().nodes.find((n) => n.id === 'code').name, '修复草稿');
  assert.ok(![...p.storage.values()].join().includes('synthetic-draft-key'));
  assert.equal(finished.status, 'completed');
});
test('无效的内置轮数和原始提示词可原样返回，恢复合法后仍能导入导出配置', async () => {
  const h = await historyFixture();
  const p = await page([h]), get = (id) => p.ids.get(id);
  get('simple-config').click();
  get('review-enabled').checked = true;
  get('review-enabled').onchange();
  get('max-rounds').value = '';
  get('max-rounds').onchange();
  get('prompt-code').value = '  保留原始空格  ';
  get('prompt-code').oninput();
  assert.equal(get('run').disabled, true);
  get('history').value = h.id;
  await get('history').onchange();
  assert.equal(p.api.getState().id, h.id, get('config-message').textContent);
  get('return-draft').click();
  assert.equal(get('max-rounds').value, '');
  assert.equal(get('prompt-code').value, '  保留原始空格  ');
  assert.equal(get('run').disabled, true);
  get('max-rounds').value = '2';
  get('max-rounds').onchange();
  assert.equal(get('run').disabled, false);
  assert.equal(p.api.readConfig().maxRounds, 2);
  const config = JSON.parse(JSON.stringify(p.api.readConfig()));
  get('save-config').click();
  assert.deepEqual(JSON.parse([...p.storage.values()][0]), config);
  get('dual-config').click();
  const file = { size: 100, text: async () => JSON.stringify(config) };
  get('config-file').files = [file];
  await get('config-file').onchange();
  assert.deepEqual(JSON.parse(JSON.stringify(p.api.readConfig())), config);
  // The valid-draft route also preserves typed but not-yet-normalized strings.
  get('prompt-code').value = '  未裁剪的合法草稿  ';
  get('prompt-code').oninput();
  get('history').value = h.id;
  await get('history').onchange();
  get('return-draft').click();
  assert.equal(get('prompt-code').value, '  未裁剪的合法草稿  ');
  assert.equal(get('run').disabled, false);
});


test('UX U01: 历史节点展示实际固定模型及原设置，未知不冒认今天默认，编辑副本才跟新默认', async () => {
  const plan = customTools.customTemplate();
  plan.nodes[1].provider = 'deepseek';
  plan.nodes[2].provider = 'anthropic';
  const first = await workflow({ task:'历史模型',config:plan,call:async(a)=>a.id });
  const h = { ...first, provider:'qwen',model:'primary-old',demo:false,
    executionModels:{requirements:{provider:'qwen',model:'primary-old'},design:{provider:'deepseek',model:'deepseek-chat'}} };
  const p=await page([h],{env:{DEEPSEEK_MODEL:'deepseek-flash',ANTHROPIC_MODEL:'new-claude'}});
  const get=(id)=>p.ids.get(id);
  get('history').value=h.id;await get('history').onchange();
  const card=(id)=>get('custom-nodes').children.find(c=>c.dataset.id===id);
  const field=(id)=>card(id).querySelectorAll('input').find(e=>e.dataset.modelField);
  const hint=(id)=>card(id).querySelectorAll('p').find(e=>e.dataset.modelSummary);
  assert.ok(field('design'), '模型字段必须标识');
  assert.match(hint('design').textContent,/deepseek-chat/);
  assert.match(hint('design').textContent,/跟随/);
  assert.doesNotMatch(hint('design').textContent,/deepseek-flash/);
  assert.match(hint('code').textContent,/未知|未记录/);
  assert.doesNotMatch(hint('code').textContent,/new-claude/);
  assert.equal(field('design').readOnly,true);
  get('edit-copy').click();
  assert.equal(field('design').readOnly,false);
  assert.equal(field('design').placeholder,'deepseek-flash');
});
test('UX U02: 远端单活忙时只观察，终态刷新后可恢复，浏览与返回无效草稿不受影响', async () => {
  const source=await workflow({task:'远端任务',call:async(a)=>{if(a.id==='design')throw Error('临时');return a.id}});
  const h={...source,provider:'qwen',model:'old',demo:true,status:'running'};
  const histories=[h], opts={busy:true,manualTimers:true};
  const p=await page(histories,opts),get=(id)=>p.ids.get(id);
  assert.equal(get('run').disabled,true,'服务端忙应阻止新运行');
  assert.equal(get('stop').disabled,true);
  get('task').value='不应覆盖';
  get('workflow-kind').value='custom';get('workflow-kind').onchange();
  const name=get('custom-nodes').querySelectorAll('input')[1];name.value='';name.oninput();
  get('history').value=h.id;await get('history').onchange();
  assert.equal(p.api.getState().status,'running');
  assert.equal(get('resume').disabled,true);
  histories[0]={...h,status:'cancelled',error:'另页停止'};
  opts.busy=false;
  await p.api.refresh();
  assert.equal(p.api.getState().status,'cancelled');
  assert.equal(get('resume').disabled,false);
  assert.ok(opts.cleared,'终态必须停止观察轮询');
  get('return-draft').click();
  assert.equal(get('task').value,'不应覆盖');
  assert.equal(get('run').disabled,true);
  assert.equal(get('workflow-kind').value,'custom');
  assert.equal(get('custom-nodes').querySelectorAll('input')[1].value,'');
});
test('UX U03: 真实模式明确关闭演示强制拒绝，保留独立离线偏好并使用有效配置',async()=>{
  const p=await page(),get=id=>p.ids.get(id),customForce=()=>get('custom-nodes').querySelectorAll('input')[0];
  get('dual-config').click();
  assert.equal(customForce().checked,false,'真实模式不可显示强制首拒勾选');
  assert.equal(customForce().disabled,true);
  assert.equal(p.api.readConfig().forceRevisionDemo,false);
  get('demo').checked=true;get('demo').onchange();
  assert.equal(customForce().checked,true);
  get('demo').checked=false;get('demo').onchange();
  assert.equal(customForce().checked,false);
  assert.equal(p.api.readConfig().forceRevisionDemo,false);
  get('demo').checked=true;get('demo').onchange();
  assert.equal(customForce().checked,true);
  get('workflow-kind').value='preset';get('workflow-kind').onchange();
  get('force-revision').checked=true;get('force-revision').onchange();
  get('demo').checked=false;get('demo').onchange();
  assert.equal(get('force-revision').checked,false);
  assert.equal(p.api.readConfig().forceRevisionDemo,false);
  get('demo').checked=true;get('demo').onchange();
  assert.equal(get('force-revision').checked,true);
});


test('新网页默认标准预设，选择用途创建独立可编辑副本且不改任务内容或调用模型', async () => {
  const p = await page([], { freshDraft: true });
  const el = id => p.ids.get(id);
  assert.equal(el('workflow-preset').value, 'standard');
  assert.deepEqual(JSON.parse(JSON.stringify(p.api.readConfig())), presetCatalog.createPresetConfig('standard'));
  assert.equal(p.storage.size, 0);
  el('task').value = '原有任务';
  for (const meta of presetCatalog.PRESET_CATALOG) {
    el('workflow-preset').value = meta.id;
    el('workflow-preset').onchange();
    assert.equal(el('task').value, '原有任务');
    assert.deepEqual(JSON.parse(JSON.stringify(p.api.readConfig({ keepOfflinePreference: true }))), presetCatalog.createPresetConfig(meta.id));
  }
  el('workflow-preset').value = 'standard';
  el('workflow-preset').onchange();
  const field = el('custom-nodes').querySelectorAll('textarea')[0];
  field.value = '自定义草稿';
  field.oninput();
  assert.equal(el('workflow-preset').value, '');
  assert.match(el('preset-summary').textContent, /自定义/);
  el('undo').click();
  assert.equal(el('workflow-preset').value, 'standard');
  assert.equal(p.requests.length, 0);
});

test('已有有效内置或自定义草稿在首开时不被新默认重写', async () => {
  const saved = presetCatalog.createPresetConfig('quick');
  saved.nodes[0].name = '我自己的需求节点';
  for (const draft of [defaultWorkflowConfig, saved]) {
    const p = await page([], { savedDraft: draft });
    assert.deepEqual(JSON.parse(JSON.stringify(p.api.readConfig({ keepOfflinePreference: true }))), draft);
    assert.deepEqual(JSON.parse([...p.storage.values()][0]), draft);
  }
});

test('纠错来源标记与模型服务商选择框之间不显示多余文本符号', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<label for="provider">02 \/ 模型服务商<\/label>\s*<select id="provider"/,
    '已闭合的 label 与 select 之间只允许空白，不应产生可见的孤立 >');
});
