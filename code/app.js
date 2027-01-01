let viewState;
try {
  viewState = await import('./view-state.mjs');
} catch (error) {
  document.getElementById('status').textContent = '后端版本过旧或资源未加载，请重启启动.cmd';
  document.getElementById('connection').textContent =
    '请关闭所有旧启动窗口，重新运行启动.cmd并刷新网页。';
  document.getElementById('run').disabled = true;
  document.getElementById('resume').disabled = true;
  throw error;
}
const { executionConfig, needsBackendRestart, presetReviewLabel } = viewState;
let customTools;
try {
  customTools = await import('./custom-config.mjs');
} catch (error) {
  document.getElementById('status').textContent = '请重启启动.cmd以加载自定义编排后端';
  document.getElementById('run').disabled = true;
  throw error;
}
const { validateCustomConfig, customTemplate } = customTools;
let catalog;
try {
  catalog = await import('./preset-catalog.mjs');
} catch (error) {
  document.getElementById('status').textContent = '无法加载工作流预设，请重启本机服务';
  document.getElementById('run').disabled = true;
  throw error;
}
const { DEFAULT_PRESET_ID, PRESET_CATALOG, createPresetConfig, matchPreset } = catalog;
let canvasTools;
try {
  canvasTools = await import('./graph-canvas.mjs');
} catch (error) {
  document.getElementById('status').textContent = '请重启启动.cmd以加载拖拽画布';
  throw error;
}
const { renderGraphCanvas } = canvasTools;
const { drawNodeEditor } = await import('./node-editor.mjs');
const { codeExport, zipFiles, needsCodeArchive, versions, report, currentOutputs, changes, executionTimeline, metricLines, executionPreview, previewText, chooseVersionPair } =
  await import('./artifacts.mjs');
const { createDeliveryPanel } = await import('./delivery-ui.mjs');
const $ = (id) => document.getElementById(id);
const names = {
  requirements: '需求分析',
  design: '架构设计',
  testplan: '测试规划',
  code: '编码实现',
  review: '审查决策',
};
const roles = {
  requirements: '需求 Agent',
  design: '设计 Agent',
  testplan: '设计 Agent · 并行任务',
  code: '编码 Agent',
  review: '设计 Agent · 审查任务',
};
const baseNames = { ...names },
  baseRoles = { ...roles };
const configIds = [
  'workflow-preset',
  'workflow-kind',
  'add-node',
  'parallel-planning',
  'review-enabled',
  'max-rounds',
  'force-revision',
  'prompt-requirements',
  'prompt-design',
  'prompt-code',
  'save-config',
  'export-config',
  'import-config',
  'reset-config',
  'simple-config',
  'dual-config',
];
const storageKey = 'se-flow-workflow-config-v1';
let state = { outputs: {}, messages: [], events: [] },
  tab = 'requirements',
  running = false,
  remoteBusy = false,
  checkingBusy = false,
  histories = [],
  liveStatuses = {},
  usageEvents = {},
  backendCompatible = false;
let providerSettings = {},
  modelQuery = 0;
const extraKeys = new Map();
const providerLabel = (id) => providerSettings[id]?.name || id || '千问';
let customDraft = customTemplate();
let presetDemoPreference = false;
let correctionDraftInfo = null;
function syncCorrectionOrigin() {
  const source=activeRun()?state.correctionSource:correctionDraftInfo?.source;
  $('correction-origin').hidden=!source;
  $('correction-clear').hidden=!source || activeRun();
  $('correction-clear').disabled=running;
  if (!source) { $('correction-origin').textContent='';return; }
  const edited=activeRun()?source.taskEdited:$('task').value!==correctionDraftInfo.initialTask;
  $('correction-origin').textContent='来源：验收失败工件 '+source.sourceRunId+' / '+source.source+' / 第 '+(source.version??'未记录')+' 版；下载SHA-256 '+source.downloadSha+
    '。用户选择 '+source.files.length+' 文件'+(source.completeSelection?'（原包已识别文件全部选中）':'（部分材料）')+'。'+
    (edited?'任务文本已编辑，来源仅代表创建时工件，不证明修改后的文本仍逐字匹配。':'')+
    (activeRun()?' 外部失败信息是用户记录；新工程需另行实际验收。':' 请审核完整任务文本，手动点击运行后才调用模型。');
}
function bindNodeNames(config) {
  for (const k of Object.keys(names)) delete names[k];
  Object.assign(names, baseNames);
  Object.assign(roles, baseRoles);
  if (config.kind === 'custom')
    for (const n of config.nodes) {
      names[n.id] = n.name;
      roles[n.id] = n.role;
    }
}
const templates = {
  todo: '用 Python 标准库实现一个命令行待办清单，支持添加、查看和完成任务，JSON文件持久化，拒绝空标题，处理不存在的编号。代码不超过150行。',
  grade:
    '用 Python 实现学生成绩统计，支持输入姓名和0到100的成绩，计算平均分、最高分、最低分，处理空数据及非法成绩。代码不超过100行。',
  expense:
    '用 Python 实现命令行记账工具，支持添加金额和分类，按分类统计支出，保存到JSON文件，校验金额为正数。代码不超过120行。',
};
function cleanConfig(value) {
  if (value?.kind === 'custom') return validateCustomConfig(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('编排必须是JSON对象');
  const maxRounds = Number(value.maxRounds ?? 2);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 3)
    throw Error('编码轮数必须是1至3的整数');
  for (const key of ['parallelPlanning', 'reviewEnabled', 'forceRevisionDemo'])
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw Error(key + '必须为布尔值');
  const prompts = {};
  for (const role of ['requirements', 'design', 'code']) {
    const text = value.agentPrompts?.[role] ?? '';
    if (typeof text !== 'string' || text.length > 6000) throw Error('Agent指令必须是6000字以内的文本');
    if (text.trim()) prompts[role] = text.trim();
  }
  return {
    parallelPlanning: value.parallelPlanning ?? true,
    reviewEnabled: value.reviewEnabled ?? true,
    maxRounds,
    forceRevisionDemo: value.forceRevisionDemo ?? false,
    agentPrompts: prompts,
  };
}
function readConfig({ keepOfflinePreference = false } = {}) {
  if ($('workflow-kind').value === 'custom') {
    const c = cleanConfig(customDraft);
    if (!keepOfflinePreference && !$('demo').checked) c.forceRevisionDemo = false;
    return c;
  }
  return cleanConfig({
    parallelPlanning: $('parallel-planning').checked,
    reviewEnabled: $('review-enabled').checked,
    maxRounds: Number($('max-rounds').value),
    forceRevisionDemo: $('demo').checked ? $('force-revision').checked : keepOfflinePreference && presetDemoPreference,
    agentPrompts: {
      requirements: $('prompt-requirements').value,
      design: $('prompt-design').value,
      code: $('prompt-code').value,
    },
  });
}

let selectedNode = 'requirements',
  beforeHistory = null;
const viewportState = { scale: 1, x: 0, y: 0 };
let undo = [],
  redo = [],
  lastDraft = structuredClone(customDraft),
  lastField;
const activeRun = () => !!state.id;
const isCustom = () => $('workflow-kind').value === 'custom';
function resetUndo() {
  undo = [];
  redo = [];
  lastField = null;
  lastDraft = structuredClone(customDraft);
}
// History describes the pinned execution identity, not today's provider preset.
// Keep raw node settings intact so 'edit as new' follows the current default.
function syncNodeModels() {
  if (!isCustom()) return;
  for (const card of $('custom-nodes').children) {
    const n = customDraft.nodes.find((x) => x.id === card.dataset?.id);
    if (!n) continue;
    const input = [...card.querySelectorAll('input')].find((x) => x.dataset.modelField);
    const select = [...card.querySelectorAll('select')].find((x) => x.dataset.modelProvider);
    const note = [...card.querySelectorAll('p')].find((x) => x.dataset.modelSummary);
    if (!input || !select || !note) continue;
    const historical = activeRun();
    const primary = historical ? state.provider || 'qwen' : $('provider').value;
    const p = n.provider || primary;
    input.readOnly = historical;
    select.disabled = running || historical;
    if (!historical) {
      input.placeholder = p === primary ? '跟随全局模型' : providerSettings[p]?.model || '输入模型 ID';
      note.textContent = '';
      note.hidden = true;
      continue;
    }
    const pin = state.executionModels?.[n.id];
    const validPin = pin?.provider === p && typeof pin.model === 'string' && pin.model.trim() &&
      (!n.model || n.model === pin.model);
    // Older runs without pin metadata can still inherit an explicit node or
    // recorded global model; a cross-provider implicit default is unknowable.
    const pinnedModel = pin ? (validPin ? pin.model : '') :
      n.model || (p === primary ? state.model : '') || '';
    const source = n.model ? '显式模型 ' + n.model :
      p === primary ? '跟随全局模型' : '跟随该服务商默认';
    input.placeholder = pinnedModel || '历史模型未知';
    note.hidden = false;
    note.textContent = '原设置：' + (n.provider ? providerLabel(p) : '跟随全局服务商') +
      ' / ' + source + '；' + (state.demo ? '离线演示未调用模型；记录模型：' :
      pin && validPin ? '记录的执行模型：' : '历史执行模型：') +
      providerLabel(p) + ' / ' + (pinnedModel || '未知（原记录未确认）') +
      '。编辑为新流程后可更换。';
  }
}
function syncActions() {
  const unavailable = running || remoteBusy || checkingBusy;
  $('undo').disabled = running || !isCustom() || !undo.length;
  $('redo').disabled = running || !isCustom() || !redo.length;
  $('edit-copy').disabled = running || !activeRun();
  $('return-draft').disabled = running || !beforeHistory;
  $('resume').disabled =
    unavailable ||
    !backendCompatible ||
    state.retryable === false ||
    !['failed', 'cancelled', 'interrupted'].includes(state.status);
  $('run').disabled = unavailable || !backendCompatible || draftInvalid;
  $('add-node').disabled = running || customDraft.nodes.length >= 12;
  $('node-picker').disabled = running;
  $('rerun').disabled =
    unavailable ||
    !backendCompatible ||
    !state.config ||
    state.status !== 'completed' ||
    !state.outputs?.[tab];
  if (isCustom()) {
    const demo = $('custom-nodes').querySelectorAll('input')[0];
    if (demo) {
      demo.disabled = running || !$('demo').checked;
      demo.checked = $('demo').checked && !!customDraft.forceRevisionDemo;
    }
  }
  syncNodeModels();
  syncCorrectionOrigin();
  $('run-lifecycle').textContent = running
    ? '当前页正在执行。关闭或刷新运行页会中止，请从历史检查点恢复。'
    : remoteBusy
      ? observerFailures >= 5
        ? '暂时无法确认其他页面的运行状态。回到本页后会重新核对。'
        : '另一页面或客户端正在执行。当前可编辑草稿或观察历史，暂不能启动、恢复或停止别页任务。'
      : checkingBusy
        ? '正在确认服务空闲状态…'
        : '本机同时运行一个流程。关闭或刷新运行页会中止，可从历史检查点恢复。';
  scheduleObserver();
}
function editDraft(force = false) {
  if (running || (!activeRun() && !force)) return;
  if (activeRun()) correctionDraftInfo=null;
  state = { outputs: {}, messages: [], events: [] };
  liveStatuses = {};
  usageEvents = {};
  $('history').value = '';
  $('status').textContent = '编辑新流程';
  $('status').dataset.kind = '';
  $('log').textContent = '';
  tab = isCustom() ? selectedNode : 'requirements';
  syncActions();
}
function stash() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(readConfig({ keepOfflinePreference: true })));
    return true;
  } catch {
    return false;
  }
}
let draftInvalid = false;
function invalidDraft(e) {
  draftInvalid = true;
  refreshPresetSummary();
  configMessage(e.message, true);
  syncActions();
  $('flow').replaceChildren(make('p', '修正节点属性后即可继续编辑画布。', 'small'));
  $('graph-context').textContent = '当前为编辑草稿。修正编排后可以继续使用画布。';
  $('output-tabs').replaceChildren();
  // A draft has no execution timeline, even if that was the selected tab in history.
  $('text').classList.toggle('visually-hidden', false);
  for (const id of ['timeline', 'trace-table', 'versions'])
    $(id).classList.toggle('visually-hidden', true);
  $('text').textContent = '等待有效的工作流配置。';
  $('metrics').textContent = '';
  $('request-metrics').textContent = '';
  $('rerun-preview').textContent = '';
  for (const id of ['export', 'report', 'download', 'copy', 'rerun']) $(id).disabled = true;
  deliveryPanel.render({ state, config:state.config, tab, running, invalid:true });
}
function changed(message, field) {
  editDraft();
  if (isCustom()) {
    if (JSON.stringify(customDraft) !== JSON.stringify(lastDraft)) {
      if (!field || field !== lastField) {
        undo.push(lastDraft);
        if (undo.length > 50) undo.shift();
      }
      lastField = field;
      lastDraft = structuredClone(customDraft);
      redo = [];
    }
  }
  try {
    readConfig();
  } catch (e) {
    invalidDraft(e);
    return;
  }
  draftInvalid = false;
  refreshPresetSummary();
  const saved = stash();
  configMessage(message + (saved ? ' · 已自动保存编排' : ' · 本机存储不可用'));
  syncMode();
  show();
}
function travel(from, to) {
  if (running || !from.length) return;
  editDraft();
  to.push(structuredClone(customDraft));
  customDraft = from.pop();
  lastDraft = structuredClone(customDraft);
  lastField = null;
  renderCustomEditor();
  changed('已更新草稿');
}
function loadPlan(raw, label) {
  const config = cleanConfig(raw);
  const previous = isCustom() && config.kind === 'custom' ? structuredClone(customDraft) : null;
  editDraft(true);
  writeConfig(config);
  if (previous) undo.push(previous);
  changed(label);
}
function writeConfig(value) {
  const c = cleanConfig(value);
  draftInvalid = false;
  $('workflow-kind').value = c.kind === 'custom' ? 'custom' : 'preset';
  if (c.kind === 'custom') {
    customDraft = structuredClone(c);
    viewportState.initialized = false;
    selectedNode = c.nodes[0].id;
    renderCustomEditor();
  } else {
    $('parallel-planning').checked = c.parallelPlanning;
    $('review-enabled').checked = c.reviewEnabled;
    $('max-rounds').value = c.maxRounds;
    presetDemoPreference = c.forceRevisionDemo;
    $('force-revision').checked = $('demo').checked && presetDemoPreference;
    for (const role of ['requirements', 'design', 'code'])
      $('prompt-' + role).value = c.agentPrompts[role] || '';
  }
  resetUndo();
  syncEditorMode();
  syncMode();
  show();
}
function syncEditorMode() {
  $('preset-editor').classList.toggle('visually-hidden', isCustom());
  $('custom-editor').classList.toggle('visually-hidden', !isCustom());
  refreshPresetSummary();
}
function activeConfig() {
  return activeRun() ? executionConfig(state, null) : readConfig();
}
function nodeIds(config) {
  return config.kind === 'custom'
    ? config.nodes.map((n) => n.id)
    : [
        'requirements',
        'design',
        ...(config.parallelPlanning ? ['testplan'] : []),
        'code',
        ...(config.reviewEnabled ? ['review'] : []),
      ];
}
function syncMode() {
  $('connection').hidden = backendCompatible && $('demo').checked;
  $('list-models').disabled = running || $('demo').checked || !backendCompatible;
  $('available-models').disabled = running;
  syncExtraKeys();
  $('force-revision').disabled = running || !$('demo').checked || !$('review-enabled').checked;
  $('force-revision').checked = $('demo').checked && presetDemoPreference;
  $('max-rounds').disabled = running || !$('review-enabled').checked;
  syncActions();
  if ($('demo').checked) {
    $('calls-hint').textContent = '离线演示使用固定示例，不调用模型。';
    return;
  }
  if (isCustom()) {
    $('calls-hint').textContent =
      '自定义流程首轮预计 ' + customDraft.nodes.length + ' 次逻辑节点执行；返工可能增加节点执行，重试和续写可能增加 HTTP 尝试。';
    return;
  }
  let c;
  try {
    c = readConfig();
  } catch (e) {
    invalidDraft(e);
    return;
  }
  const first = 3 + (c.parallelPlanning ? 1 : 0) + (c.reviewEnabled ? 1 : 0),
    maximum = first + (c.reviewEnabled ? (c.maxRounds - 1) * 2 : 0);
  $('calls-hint').textContent =
    '真实模式预计 ' +
    first +
    (maximum > first ? ' 至 ' + maximum : '') +
    ' 次逻辑节点执行（无额外重试/续写），HTTP 尝试可能更多。';
}

function populateProviders() {
  const groups = new Map();
  for (const [id, c] of Object.entries(providerSettings)) {
    if (!groups.has(c.group)) {
      const group = make('optgroup');
      group.label = c.group;
      groups.set(c.group, group);
    }
    groups.get(c.group).append(new Option(c.name, id));
  }
  $('provider').replaceChildren(...groups.values());
}
function connectionHint(c) {
  if (c.setup) return c.setup;
  const status = c.hasKey ? '已配置密钥' : c.requiresKey ? '需填写密钥' : '密钥可选';
  return [c.host, status + '（' + c.keyEnv + '）', c.hint].filter(Boolean).join(' · ');
}
function syncExtraKeys() {
  const used = new Set(
    isCustom() && !$('demo').checked
      ? customDraft.nodes
          .map((n) => n.provider)
          .filter((id) => id && id !== $('provider').value && providerSettings[id])
      : []
  );
  const box = $('provider-keys');
  box.hidden = !used.size;
  if (used.size !== extraKeys.size || [...used].some((id) => !extraKeys.has(id))) {
    const rows = [];
    for (const id of extraKeys.keys()) if (!used.has(id)) extraKeys.delete(id);
    for (const id of used) {
      const c = providerSettings[id],
        label = make('label', c.name + ' API Key');
      const input = extraKeys.get(id) || make('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.placeholder = c.hasKey ? '已配置，留空即可' : c.keyEnv;
      label.append(input);
      rows.push(label, make('div', connectionHint(c), 'small'));
      extraKeys.set(id, input);
    }
    box.replaceChildren(...rows);
  }
  for (const input of extraKeys.values()) input.disabled = running;
}
function updateProvider() {
  const c = providerSettings[$('provider').value];
  if (!c) return;
  modelQuery++;
  extraKeys.clear();
  $('provider-keys').replaceChildren();
  $('model').value = c.model;
  $('model-options').replaceChildren(...(c.models || []).map((id) => new Option(id, id)));
  $('models-note').textContent = '';
  $('available-models').hidden = true;
  $('available-models').replaceChildren();
  $('list-models').hidden = !c.canList || !!c.setup;
  $('key').value = '';
  $('key').placeholder = c.hasKey ? '已配置，留空即可' : c.requiresKey ? c.keyEnv : '本地服务可留空';
  $('connection').textContent = connectionHint(c);
}
$('list-models').onclick = async () => {
  const query = ++modelQuery;
  $('models-note').textContent = '正在获取模型列表…';
  $('available-models').hidden = true;
  try {
    const response = await fetch('/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: $('provider').value, key: $('key').value }),
    });
    const { models, error } = await response.json();
    if (query !== modelQuery) return;
    if (!response.ok) throw Error(error);
    if (!models.length) throw Error('未找到模型，请手动填写模型 ID。');
    $('available-models').replaceChildren(
      new Option('选择模型（共 ' + models.length + ' 个）', ''),
      ...models.map((id) => new Option(id, id))
    );
    $('available-models').hidden = false;
    $('models-note').textContent = '请选择支持文本对话的模型。';
  } catch (e) {
    if (query === modelQuery) $('models-note').textContent = e.message;
  }
};
$('available-models').onchange = () => {
  if (!$('available-models').value) return;
  $('model').value = $('available-models').value;
  $('model').oninput();
  $('available-models').value = '';
};
function lock(value) {
  running = value;
  for (const id of [
    'run',
    'task',
    'provider',
    'model',
    'key',
    'demo',
    'template',
    'history',
    ...configIds,
  ])
    $(id).disabled = value;
  for (const el of $('custom-nodes').querySelectorAll('input,select,textarea,button'))
    el.disabled = value;
  $('run').disabled = value || !backendCompatible;
  $('stop').disabled = !value;
  $('resume').disabled =
    value ||
    !backendCompatible ||
    state.retryable === false ||
    !['failed', 'cancelled', 'interrupted'].includes(state.status);
  if (!backendCompatible)
    $('connection').textContent = '后端未连接或版本过旧，请关闭旧服务并重新运行启动.cmd。';
  syncMode();
}
function make(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function customChanged(field) {
  changed('已更新自定义编排', field);
}
function selectNode(id) {
  selectedNode = id;
  if (!running) renderCustomEditor();
  $('node-picker').value = id;
  for (const c of $('custom-nodes').children) if (c.dataset?.id) c.hidden = c.dataset.id !== id;
  tab = id;
  show();
}
function renderCustomEditor() {
  if (!customDraft.nodes.some((n) => n.id === selectedNode)) selectedNode = customDraft.nodes[0].id;
  drawNodeEditor({
    $,
    make,
    providerSettings,
    customDraft,
    selectedNode,
    customChanged,
    renderCustomEditor,
    running,
    document,
    Option,
  });
}

function nodeStatus(id) {
  const entry = state.nodeStates?.[id];
  if (state.retryable === false && state.events?.at(-1)?.agent === id) return 'limit';
  return (
    liveStatuses[id] ||
    (typeof entry === 'string' ? entry : entry?.status) ||
    ((state.outputs || {})[id] ? 'done' : 'waiting')
  );
}
function nodeButton(id) {
  const button = make('button', undefined, 'node ' + nodeStatus(id) + (tab === id ? ' selected' : ''));
  button.id = 'node-' + id;
  button.type = 'button';
  button.append(
    make('span', roles[id], 'number'),
    make('strong', names[id]),
    make(
      'span',
      {
        running: '正在执行…',
        done: '已完成，产物已交接',
        completed: '已完成，产物已交接',
        limit: '轮数已用完，请新建运行',
        failed: '失败，可恢复',
        cancelled: '已停止，可恢复',
        interrupted: '已中断，可恢复',
        waiting: '等待执行',
      }[nodeStatus(id)] || nodeStatus(id)
    )
  );
  button.onclick = () => {
    tab = id;
    show();
  };
  return button;
}
function renderGraph() {
  const config = activeConfig();
  bindNodeNames(config);
  $('graph-context').textContent = activeRun()
    ? '当前为运行记录。编辑任意属性将创建独立草稿，原记录保留。'
    : '点击节点查看产物或修改自定义属性。实际执行以本次编排为准。';
  const graph = $('flow');
  graph.replaceChildren();
  if (config.kind === 'custom') {
    renderGraphCanvas(graph, config, {
      editable: !running && !activeRun(),
      status: nodeStatus,
      message: (msg) => configMessage(msg, true),
      selectedNode,
      view: viewportState,
      onSelect: selectNode,
      onChange: (next) => {
        customDraft = next;
        renderCustomEditor();
        customChanged();
      },
    });
  } else {
    graph.append(nodeButton('requirements'), make('div', '→', 'arrow'));
    const lane = make('div', undefined, 'lane');
    lane.append(nodeButton('design'));
    if (config.parallelPlanning) lane.append(nodeButton('testplan'));
    graph.append(lane, make('div', '→', 'arrow'), nodeButton('code'));
    if (config.reviewEnabled) {
      const row = make('div', undefined, 'review-row');
      row.append(nodeButton('review'));
      const condition = make('div', undefined, 'condition');
      condition.append(
        make('b', '条件分支与循环'),
        make('div', '审查通过 → 完成'),
        make('div', `审查不通过 → 修复编码 → 再次审查（最多 ${config.maxRounds} 轮）`)
      );
      row.append(condition);
      graph.append(row);
    }
  }
  const tabs = $('output-tabs');
  tabs.replaceChildren();
  const system = {
    '@state': '共享状态',
    '@timeline': '执行时间轴',
    '@trace': '事件追踪',
    '@diff': '版本对比',
  };
  for (const id of [...nodeIds(config), ...Object.keys(system)]) {
    const b = make('button', system[id] || names[id], tab === id ? 'active' : '');
    b.dataset.tab = id;
    b.onclick = () => {
      if (config.kind === 'custom' && !system[id]) selectNode(id);
      else {
        tab = id;
        show();
      }
    };
    tabs.append(b);
  }
}

function showTimeline() {
  const rows = executionTimeline(state.events);
  const timeline = $('timeline');
  timeline.replaceChildren();
  if (!rows.length) {
    timeline.append(make('p', '节点执行完成后显示实际时间轴。', 'small'));
    return;
  }
  const start = rows[0].start,
    span = Math.max(1, Math.max(...rows.map((row) => row.end)) - start);
  timeline.append(
    make('p', '各条形共用时间刻度。重叠表示并行，横轴跨度 ' + (span / 1000).toFixed(2) + ' 秒。', 'small')
  );
  for (const row of rows) {
    const container = make('div', undefined, 'timeline-row');
    const track = make('div', undefined, 'timeline-track');
    const bar = make('div', undefined, 'timeline-bar' + (row.failed ? ' failure' : ''));
    bar.style.left = ((row.start - start) / span) * 100 + '%';
    bar.style.width = ((row.end - row.start) / span) * 100 + '%';
    bar.title = new Date(row.start).toLocaleTimeString() + ' · ' + (row.end - row.start) + ' ms';
    track.append(bar);
    container.append(
      make('span', (names[row.id] || row.id) + (row.round ? ' · ' + row.round : '')),
      track,
      make('span', row.end - row.start + ' ms')
    );
    timeline.append(container);
  }
}
let versionContext = '';
function showVersions(ids) {
  const choices = ids.filter((id) => versions(state, id).length > 1);
  const picker = $('version-node'),
    selected = picker.value;
  picker.replaceChildren(...choices.map((id) => new Option(names[id], id)));
  picker.disabled = !choices.length;
  const box = $('diff');
  box.replaceChildren();
  if (!choices.length) {
    $('version-note').textContent = '同一节点生成两版产物后，可在这里查看逐行变化。';
    for (const id of ['version-before', 'version-after']) {
      $(id).replaceChildren();
      $(id).disabled = true;
    }
    versionContext = '';
    return;
  }
  const id = choices.includes(selected) ? selected : choices.includes('code') ? 'code' : choices[0];
  picker.value = id;
  const list = versions(state, id), key = (state.id || '') + ':' + id;
  const before = $('version-before'), after = $('version-after');
  const pair = chooseVersionPair(list, key === versionContext ? before.value : '', key === versionContext ? after.value : '');
  versionContext = key;
  for (const picker of [before, after]) {
    picker.replaceChildren(...list.map((v, i) => new Option('第 ' + v.round + ' 轮 · 记录 ' + (i + 1), String(i))));
    picker.disabled = false;
  }
  before.value = String(pair.before);
  after.value = String(pair.after);
  const a = list[pair.before], b = list[pair.after];
  $('version-note').textContent = '第 ' + a.round + ' 轮 → 第 ' + b.round + ' 轮　绿色为新增，红色为删除';
  for (const line of changes(a.text, b.text).split('\n'))
    box.append(
      make('span', line, line.startsWith('+ ') ? 'added' : line.startsWith('- ') ? 'removed' : '')
    );
}
function show() {
  if (draftInvalid) return;
  const config = activeConfig(),
    ids = nodeIds(config);
  if (!ids.includes(tab) && !tab.startsWith('@')) tab = ids[0];
  bindNodeNames(config);
  const timeline = tab === '@timeline';
  $('timeline').classList.toggle('visually-hidden', !timeline);
  if (timeline) showTimeline();
  const trace = tab === '@trace',
    diff = tab === '@diff';
  $('text').classList.toggle('visually-hidden', timeline || trace || diff);
  $('trace-table').classList.toggle('visually-hidden', !trace);
  $('versions').classList.toggle('visually-hidden', !diff);
  $('text').textContent =
    tab === '@state' ? JSON.stringify(state, null, 2) : state.outputs?.[tab] || '此节点尚未生成产物。';
  if (diff) showVersions(ids);
  if (trace) {
    $('trace-body').replaceChildren();
    for (const e of state.events || []) {
      const tr = make('tr');
      const verdict = e.approved === true ? '通过' : e.approved === false ? '拒绝' : '';
      tr.append(
        make('td', e.time ? new Date(e.time).toLocaleTimeString() : ''),
        make('td', e.type || ''),
        make(
          'td',
          [
            names[e.agent] || e.agent || e.agents?.join('、'),
            e.round ? '第' + e.round + '轮' : '',
            verdict,
            e.issues?.join('、'),
            e.error || e.phase || '',
            e.usage?.total_tokens ? e.usage.total_tokens + ' Tokens' : '',
            e.type?.startsWith('http-') ? '段 ' + e.segment + ' / 尝试 ' + e.attempt : '',
            e.type === 'http-response' ? 'HTTP ' + e.status : '',
          ]
            .filter(Boolean)
            .join(' · ')
        )
      );
      $('trace-body').append(tr);
    }
  }
  const seconds =
    Object.values(state.timings || {}).reduce((sum, x) => sum + (typeof x === 'number' ? x : 0), 0) /
    1000;
  const completed = ids.filter((id) => state.outputs?.[id]).length;
  const round =
    state.round ||
    (typeof state.iterations === 'number' ? state.iterations : state.iterations?.length) ||
    1;
  const elapsed = state.completedAt
    ? Math.max(0, (Date.parse(state.completedAt) - Date.parse(state.createdAt)) / 1000)
    : 0;
  $('metrics').textContent =
    completed +
    '/' +
    ids.length +
    ' 节点已有产物 · 节点累计 ' +
    seconds.toFixed(1) +
    ' 秒' +
    (elapsed ? ' · 首次启动至完成 ' + elapsed.toFixed(1) + ' 秒' : '') +
    (state.config?.reviewEnabled ? ' · ' + (presetReviewLabel(state) || '编码轮数 ' + round) : '') +
    (state.demo ? ' · 离线示例' : '');
  $('request-metrics').textContent = metricLines(state).join('\n');
  let preview = null;
  if (!running && state.config) {
    if (state.status === 'completed' && ids.includes(tab) && state.outputs?.[tab])
      preview = executionPreview(state, tab);
    else if (['failed', 'cancelled', 'interrupted'].includes(state.status) && state.retryable !== false)
      preview = executionPreview(state);
  }
  $('rerun-preview').textContent = preview ? (state.status === 'completed' ? '局部重跑预览\n' : '恢复预览\n') + previewText(preview, names) : '';
  $('export').disabled = $('report').disabled = running || !activeRun();
  $('copy').disabled = !selectedOutput();
  const { files, omitted } = running ? { files: [], omitted: [] } : codeExport(state, tab);
  $('download').disabled = !files.length && !omitted.length;
  $('download').textContent = files.length
    ? (needsCodeArchive(files) ? '下载当前节点 ZIP（' + files.length + '）' : '下载当前节点') +
      (omitted.length ? ' · 遗漏 ' + omitted.length : '')
    : omitted.length ? '查看当前下载遗漏（' + omitted.length + '）' : '下载当前节点';
  $('download').title = omitted.length
    ? '以下文件未导出：' + omitted.map(({ label, reason }) => label + '：' + reason).join('；')
    : '';
  syncActions();
  renderGraph();
  deliveryPanel.render({ state, config, tab, running });
}

function log(text) {
  const line = make('div', new Date().toLocaleTimeString() + '  ' + text);
  $('log').append(line);
  $('log').scrollTop = $('log').scrollHeight;
}
function configMessage(text, error = false) {
  $('config-message').dataset.kind = error ? 'error' : '';
  $('config-message').textContent = text;
}
function download(content, name, type) {
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(new Blob([content], { type }));
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
}
async function history({ selectCurrent = false } = {}) {
  const response = await fetch('/api/history?summary=1');
  if (!response.ok) throw Error('读取历史失败');
  histories = await response.json();
  const selected = selectCurrent ? state.id || '' : $('history').value;
  $('history').replaceChildren(new Option('选择最近运行记录…', ''));
  for (const h of histories)
    $('history').add(
      new Option(
        `${h.demo ? '[离线]' : '[' + providerLabel(h.provider) + ']'} ${new Date(h.createdAt).toLocaleString()} · ${h.status} · ${h.task.slice(0, 20)}`,
        h.id
      )
    );
  $('history').value = histories.some((h) => h.id === selected) ? selected : '';
}
let observerTimer, observerRequest, observerFailures = 0, missingObservedId;
const observesRun = () => !running && observerFailures < 5 &&
  (remoteBusy || (state.status === 'running' && state.id !== missingObservedId));
function scheduleObserver() {
  if (!observesRun()) {
    if (observerTimer !== undefined) clearTimeout(observerTimer);
    observerTimer = undefined;
    return;
  }
  if (observerTimer === undefined && !observerRequest) {
    observerTimer = setTimeout(() => {
      observerTimer = undefined;
      observeRun();
    }, 2000);
  }
}
function historyStatus(h) {
  $('status').textContent = '历史记录 · ' + h.status + (h.error ? ' · ' + h.error : '');
  $('status').dataset.kind = h.status === 'failed' ? 'error' : '';
  $('log').textContent = '';
  for (const e of h.events || [])
    log((names[e.agent] || e.agent || '工作流') + ' ' + e.type + (e.error ? ' · ' + e.error : ''));
}
async function refreshObservedRun() {
  if (!backendCompatible || running) return;
  if (observerRequest) return observerRequest;
  observerRequest = (async () => {
    try {
      const priorBusy = remoteBusy;
      const target = state.status === 'running' && activeRun() ? state : null;
      const response = await fetch('/api/config');
      if (!response.ok) throw Error('无法确认服务运行状态');
      const info = await response.json();
      if (running) return;
      remoteBusy = !!info.busy;
      if (target && state === target) {
        const detail = await fetch('/api/history/' + encodeURIComponent(target.id));
        if (detail.ok) {
          const next = await detail.json();
          // Do not overwrite a separately edited draft or another selected run.
          if (!running && state === target) {
            state = next;
            state.outputs = currentOutputs(next);
            liveStatuses = {};
            usageEvents = {};
            historyStatus(next);
            show();
          }
        } else if (detail.status === 404 && !remoteBusy && state === target) {
          missingObservedId = target.id;
          $('status').textContent = '历史记录已不可用，请刷新历史列表';
        } else if (!detail.ok) throw Error('无法刷新活跃历史记录');
      }
      if (!running && (remoteBusy || priorBusy || target)) await history();
      observerFailures = 0;
    } catch (e) {
      observerFailures++;
      throw e;
    } finally {
      observerRequest = undefined;
      syncActions();
    }
  })();
  return observerRequest;
}
function observeRun() {
  // Background observation is best-effort; explicit preflight reports errors.
  refreshObservedRun().catch(() => {});
}
// Same-origin pages notify each other. A fresh config read is authoritative;
// polling is limited to active busy/observed runs and stops at terminal status.
let runChannel;
if (typeof window !== 'undefined') {
  if (typeof BroadcastChannel !== 'undefined') {
    runChannel = new BroadcastChannel('se-flow-run-lifecycle');
    runChannel.onmessage = observeRun;
  }
  window.addEventListener('focus', observeRun);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) observeRun();
  });
}
function announceRunChange() {
  runChannel?.postMessage('changed');
}
function appendEvent(event) {
  if (event.state) {
    state = event.state;
    return;
  }
  const { output, progress, ...entry } = event;
  if (progress) {
    Object.assign(state, progress);
    for (const [id, node] of Object.entries(progress.nodeStates)) {
      liveStatuses[id] = node.status;
      if (node.status === 'waiting') delete state.outputs[id];
    }
  }
  if (event.type === 'done') state.outputs[event.agent] = output;
  state.events ||= [];
  state.events.push({ ...entry, time: event.time || new Date().toISOString() });
}
function receive(event) {
  appendEvent(event);
  const label = names[event.agent] || event.agent || '工作流',
    round = event.round ? '（第' + event.round + '轮）' : '';
  if (event.state?.nodeStates) {
    for (const [id, entry] of Object.entries(event.state.nodeStates)) {
      const status = typeof entry === 'string' ? entry : entry?.status;
      if (status) liveStatuses[id] = status;
    }
  }
  if (event.type === 'start') {
    selectedNode = event.agent;
    liveStatuses[event.agent] = 'running';
    tab = event.agent;
    log(label + round + ' 开始，读取共享状态');
  }
  if (event.type === 'done') {
    liveStatuses[event.agent] = 'done';
    log(label + round + ' 完成并交接产物');
  }
  if (event.type === 'skipped') {
    liveStatuses[event.agent] = 'done';
    log(label + '已有完成记录，跳过');
  }
  if (event.type === 'node-failed') {
    const entry = state.nodeStates?.[event.agent];
    liveStatuses[event.agent] = (typeof entry === 'string' ? entry : entry?.status) || 'failed';
    log(label + round + ' 节点退出：' + (event.error || '执行失败'));
  }
  if (event.type === 'checkpoint-retry') log('检查点保存重试 · ' + event.error);
  if (event.type === 'usage') {
    usageEvents[event.agent] = event.usage;
  }
  if (event.type === 'retry') log(label + ' 接口重试 ' + event.attempt);
  if (event.type === 'continuation') log(label + ' 输出较长，正在自动续写（' + event.attempt + '/2）');
  if (event.type === 'parallel')
    log('并行任务：' + (event.message || event.phase || '架构设计与测试规划共同执行'));
  if (event.type === 'branch')
    log(
      '条件分支：' +
        (event.decision || event.reason || event.message || (event.approved ? '审查通过' : '需要修复'))
    );
  if (event.type === 'loop') log('修复循环：' + (event.message || '进入下一轮编码与审查'));
  if (['failed', 'cancelled', 'interrupted'].includes(event.type)) {
    $('status').dataset.kind = 'error';
    if (event.agent) liveStatuses[event.agent] = event.type;
    $('status').textContent =
      { failed: '执行失败：', cancelled: '已停止：', interrupted: '已中断：' }[event.type] +
      (event.error || '可从未完成节点恢复');
    log(event.error || '流程已中断');
  }
  if (event.type === 'error') throw Error(event.error);
  if (event.type === 'completed') {
    if (state.outputs?.code) {
      tab = 'code';
      selectedNode = 'code';
    }
    $('status').textContent =
      '全部完成' +
      (state.demo
        ? ' · 离线示例'
        : ' · ' +
          ([
            ...new Set(Object.values(state.executionModels || {}).map((m) => providerLabel(m.provider))),
          ].join(' / ') || providerLabel($('provider').value)) +
          '生成');
    log('工作流完成，检查点和历史已保存');
  }
  show();
}
async function run(resume = false, rerunNode) {
  if (running) return;
  if (location.protocol === 'file:') {
    alert('请通过 http://127.0.0.1:3000 打开工作台后运行。');
    return;
  }
  if (!backendCompatible) {
    alert('当前后端为旧版本或未连接。请关闭所有旧启动窗口，重新运行启动.cmd后刷新网页。');
    return;
  }
  if (!$('task').value.trim()) {
    alert('请先输入需求');
    return;
  }
  if (checkingBusy) return;
  const expectedRun = resume || rerunNode ? state.id : null;
  const pendingCorrection = !resume && !rerunNode && !activeRun() ? correctionDraftInfo : null;
  const expectedTask = pendingCorrection ? $('task').value : null;
  checkingBusy = true;
  syncActions();
  try {
    await refreshObservedRun();
  } catch (e) {
    log(e.message);
    return;
  } finally {
    checkingBusy = false;
    syncActions();
  }
  if (remoteBusy) {
    log('已有流程正在运行，请等待完成后再执行。');
    return;
  }
  if (expectedRun && state.id !== expectedRun) return;
  if (pendingCorrection && (activeRun() || pendingCorrection!==correctionDraftInfo || $('task').value!==expectedTask)) {
    log('修复草稿在确认空闲期间已变化，请检查后再次点击运行。');return;
  }
  let config;
  try {
    config = readConfig();
  } catch (e) {
    configMessage(e.message);
    return;
  }
  if (!$('demo').checked) config.forceRevisionDemo = false;
  else if (!isCustom()) presetDemoPreference = config.forceRevisionDemo;
  if (resume && state.retryable === false) return;
  if (
    rerunNode &&
    !$('demo').checked &&
    !confirm(previewText(executionPreview(state, rerunNode), names) + '\n继续执行吗？')
  )
    return;
  const resumeId = state.id;
  if (!resume && !rerunNode) {
    state = {
      task: $('task').value,
      outputs: {},
      messages: [],
      events: [],
      demo: $('demo').checked,
      config,
    };
    liveStatuses = {};
    usageEvents = {};
    $('log').textContent = '';
    show();
  }
  if (rerunNode) {
    liveStatuses = {};
    usageEvents = {};
    $('log').textContent = '';
  }
  $('status').dataset.kind = '';
  lock(true);
  show();
  $('status').textContent = $('demo').checked ? '离线工作流运行中' : '模型工作流运行中';
  try {
    const response = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task: $('task').value,
        key: $('demo').checked ? '' : $('key').value,
        providerKeys: Object.fromEntries(
          [...extraKeys].filter(([, input]) => input.value.trim()).map(([id, input]) => [id, input.value])
        ),
        provider: $('provider').value,
        model: $('model').value,
        demo: $('demo').checked,
        resume,
        resumeId,
        rerunNode,
        workflow: config,
        ...(pendingCorrection ? {correctionSource:pendingCorrection.source} : {}),
      }),
    });
    if (!response.ok) {
      if (response.status === 409) remoteBusy = true;
      throw Error((await response.json()).error);
    }
    if (pendingCorrection) correctionDraftInfo=null;
    announceRunChange();
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let pending = '',
      terminal = false;
    function consume(line) {
      const event = JSON.parse(line);
      if (['failed', 'cancelled', 'interrupted', 'completed'].includes(event.type)) terminal = true;
      receive(event);
    }
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.trim()) consume(line);
      if (done) break;
    }
    if (pending.trim()) consume(pending);
    if (!terminal) throw Error('连接中断，请载入历史检查点后恢复');
  } catch (e) {
    $('status').dataset.kind = 'error';
    $('status').textContent = '运行异常 · ' + e.message;
    log(e.message);
    for (const id of nodeIds(config))
      if (liveStatuses[id] === 'running') liveStatuses[id] = 'interrupted';
  } finally {
    lock(false);
    announceRunChange();
    if (isCustom()) renderCustomEditor();
    show();
    try {
      await history({ selectCurrent: true });
    } catch (e) {
      log(e.message);
    }
  }
}

$('provider').onchange = () => {
  updateProvider();
  editDraft();
  if (isCustom()) renderCustomEditor();
  syncMode();
  show();
};
$('demo').onchange = () => {
  editDraft();
  if (isCustom()) renderCustomEditor();
  syncMode();
  show();
};
$('workflow-kind').onchange = () => {
  syncEditorMode();
  renderCustomEditor();
  changed('已切换编排方式');
};
$('node-picker').onchange = () => selectNode($('node-picker').value);
for (const id of ['version-node', 'version-before', 'version-after'])
  $(id).onchange = () => showVersions(nodeIds(activeConfig()));
$('edit-copy').onclick = () => {
  editDraft(true);
  show();
  configMessage('已创建独立草稿。');
};
$('undo').onclick = () => travel(undo, redo);
$('redo').onclick = () => travel(redo, undo);
$('add-node').onclick = () => {
  if (customDraft.nodes.length >= 12) return;
  let i = 1;
  while (customDraft.nodes.some((n) => n.id === 'step' + i)) i++;
  selectedNode = 'step' + i;
  tab = selectedNode;
  customDraft.nodes.push({
    id: selectedNode,
    name: '自定义节点 ' + i,
    role: '自定义 Agent',
    prompt: '根据用户任务和上游产物完成当前职责，并输出可交接的结果。',
    type: 'agent',
    dependsOn: [customDraft.nodes.at(-1).id],
  });
  renderCustomEditor();
  customChanged();
};
$('template').onchange = () => {
  if (templates[$('template').value]) {
    correctionDraftInfo=null;
    $('task').value = templates[$('template').value];
    editDraft();
    show();
  }
};
for (const id of ['task', 'model'])
  $(id).oninput = () => {
    if (activeRun()) {
      editDraft();
      show();
    }
    syncCorrectionOrigin();
  };
for (const id of ['parallel-planning', 'review-enabled', 'max-rounds', 'force-revision'])
  $(id).onchange = () => {
    if (id === 'force-revision' && $('demo').checked) presetDemoPreference = $('force-revision').checked;
    changed('编排已修改');
  };
for (const role of ['requirements', 'design', 'code'])
  $('prompt-' + role).oninput = () => changed('已更新提示词');
$('save-config').onclick = () => {
  try {
    localStorage.setItem(storageKey, JSON.stringify(readConfig({ keepOfflinePreference: true })));
    configMessage('编排已保存到本机浏览器，不包含 API Key。');
  } catch (e) {
    configMessage('保存失败 · ' + e.message, true);
  }
};
$('export-config').onclick = () => {
  try {
    download(JSON.stringify(readConfig({ keepOfflinePreference: true }), null, 2), 'workflow-config.json', 'application/json');
  } catch (e) {
    configMessage(e.message, true);
  }
};
$('import-config').onclick = () => $('config-file').click();
$('config-file').onchange = async () => {
  const file = $('config-file').files?.[0];
  if (!file) return;
  try {
    if (file.size > 300000) throw Error('编排文件过大');
    const value = JSON.parse(await file.text());
    if (!running) loadPlan(value, '编排已导入');
  } catch (e) {
    configMessage('导入失败 · ' + e.message, true);
  } finally {
    $('config-file').value = '';
  }
};
function populatePresetPicker() {
  const picker = $('workflow-preset');
  const group = (kind, title) => {
    const el = make('optgroup');
    el.label = title;
    el.append(...PRESET_CATALOG.filter((p) => p.group === kind).map((p) => new Option(p.title, p.id)));
    return el;
  };
  const placeholder = new Option('自定义／已修改编排（选择预设以载入副本）', '');
  placeholder.disabled = true;
  picker.replaceChildren(placeholder, group('production', '生产预设'), group('teaching', '兼容与教学演示'));
}
function refreshPresetSummary() {
  let meta = null;
  if (!draftInvalid) try {
    meta = matchPreset(readConfig({ keepOfflinePreference: true }));
  } catch {
    /* Invalid temporary form stays editable. */
  }
  $('workflow-preset').value = meta?.id || '';
  $('preset-summary').textContent = meta
    ? meta.title + ' · ' + meta.nodeCount + '节点 · 正常首轮 ' + meta.firstCalls +
      '次，预设上限 ' + meta.maxCalls + '次节点执行（不含重试、续写或手动恢复；不是HTTP次数）。' +
      meta.purpose + ' 交付：' + meta.output + '。' +
      (meta.group === 'production' ? ' 离线模式只生成固定文本，不是可执行工程；真实代码仍需独立运行验收。' : '')
    : '当前为自定义、已修改或旧编排。选择预设只载入可编辑副本，不修改任务或历史，也不发起模型请求。';
}
function loadCatalogPreset(id) {
  if (running || !id) return;
  const meta = PRESET_CATALOG.find((p) => p.id === id);
  if (!meta) return;
  loadPlan(createPresetConfig(id), '已载入' + meta.title + '的独立草稿');
}
$('workflow-preset').onchange = () => loadCatalogPreset($('workflow-preset').value);
$('reset-config').onclick = () => loadCatalogPreset('legacy-enhanced');
$('dual-config').onclick = () => loadCatalogPreset('legacy-dual');
$('simple-config').onclick = () => loadCatalogPreset('legacy-sequential');
function fillTask(h) {
  correctionDraftInfo=null;
  $('task').value = h.task;
  $('demo').checked = !!h.demo;
  $('provider').value = h.provider || 'qwen';
  updateProvider();
  $('model').value = h.model;
}
// Navigating history is independent of validating a form. Keep even temporarily
// invalid fields and editor state in memory, without retaining any API keys.
const draftFields = [
  'workflow-kind', 'template', 'max-rounds',
  'prompt-requirements', 'prompt-design', 'prompt-code',
];
const draftChecks = ['parallel-planning', 'review-enabled', 'force-revision'];
function snapshotDraft() {
  return structuredClone({
    task: $('task').value,
    demo: $('demo').checked,
    provider: $('provider').value,
    model: $('model').value,
    fields: Object.fromEntries(draftFields.map((id) => [id, $(id).value])),
    checks: Object.fromEntries(draftChecks.map((id) => [id, $(id).checked])),
    customDraft, selectedNode, tab, viewportState, undo, redo, lastDraft, presetDemoPreference, correctionDraftInfo,
  });
}
$('return-draft').onclick = () => {
  if (!beforeHistory || running) return;
  const d = beforeHistory;
  beforeHistory = null;
  fillTask(d);
  for (const id of draftFields) $(id).value = d.fields[id];
  for (const id of draftChecks) $(id).checked = d.checks[id];
  customDraft = d.customDraft;
  presetDemoPreference = d.presetDemoPreference;
  selectedNode = d.selectedNode;
  Object.assign(viewportState, d.viewportState);
  viewportState.initialized = !!d.viewportState.initialized;
  undo = d.undo;
  redo = d.redo;
  lastDraft = d.lastDraft;
  lastField = null; // the prior DOM input no longer exists
  renderCustomEditor();
  editDraft(true);
  correctionDraftInfo=d.correctionDraftInfo || null;
  tab = d.tab;
  draftInvalid = false;
  syncEditorMode();
  syncMode();
  try {
    readConfig();
  } catch (e) {
    invalidDraft(Error('已返回先前的草稿 · ' + e.message));
    return;
  }
  configMessage('已返回先前的草稿' + (stash() ? ' · 已自动保存编排' : ' · 本机存储不可用'));
  show();
};
$('history').onchange = async () => {
  const id = $('history').value;
  if (!id || running) return;
  try {
    const response = await fetch('/api/history/' + encodeURIComponent(id));
    if (!response.ok) throw Error('找不到历史记录，请刷新');
    const h = await response.json();
    if (running || $('history').value !== id) return;
    const config = cleanConfig(
      h.config || {
        parallelPlanning: false,
        reviewEnabled: false,
        maxRounds: 1,
        forceRevisionDemo: false,
        agentPrompts: {},
      }
    );
    if (!activeRun()) beforeHistory = snapshotDraft();
    state = h;
    missingObservedId = undefined;
    observerFailures = 0;
    state.outputs = currentOutputs(h);
    liveStatuses = {};
    usageEvents = {};
    tab = h.outputs.code ? 'code' : nodeIds(config)[0];
    fillTask(h);
    writeConfig(config);
    historyStatus(h);
    configMessage('已载入本次实际编排。');
    lock(false);
    show();
  } catch (e) {
    configMessage('历史载入失败 · ' + e.message, true);
  }
};
$('run').onclick = () => run();
$('resume').onclick = () => run(true);
$('rerun').onclick = () => {
  if (!running && !$('rerun').disabled) return run(false, tab);
};
$('stop').onclick = async () => {
  try {
    const response = await fetch('/api/cancel', { method: 'POST' });
    if (!response.ok) throw Error('停止失败');
    log('已请求停止，等待运行中的节点退出');
  } catch (e) {
    log(e.message);
  }
};
$('export').onclick = () =>
  download(JSON.stringify(state, null, 2), 'workflow-result.json', 'application/json');
$('report').onclick = async () => {
  const baseReport = report(state, nodeIds(activeConfig()), names, $('metrics').textContent);
  download(baseReport + '\n' + await deliveryPanel.reportSection(), '实验报告.md', 'text/markdown');
};
function selectedOutput() {
  return tab === '@state' ? JSON.stringify(state, null, 2) : state.outputs?.[tab] || '';
}
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(selectedOutput());
    log('当前产物已复制');
  } catch {
    log('复制失败，请手动选择文本复制');
  }
};
$('download').onclick = () => {
  const { files, omitted } = codeExport(state, tab);
  if (omitted.length)
    log('下载遗漏 ' + omitted.length + ' 项（请手动检查并补齐）：' +
      omitted.map(({ label, reason }) => label + '：' + reason).join('；'));
  if (needsCodeArchive(files)) download(zipFiles(files), 'workflow-code.zip', 'application/zip');
  else if (files.length) download(files[0].content, files[0].name, 'text/plain');
  if (files.length) log('已请求下载 ' + files.length + ' 个文件，请检查文件名后独立验收。');
};

function createCorrection(result) {
  if (running || !activeRun() || state.id!==result.source.sourceRunId)
    throw Error('已离开对应失败工件，请重新打开原历史记录。');
  if (histories.length>=30 && histories.at(-1)?.id===state.id)
    throw Error('原运行位于30条历史上限的最后一条，新增会淘汰原记录。请先保存原包与验收报告、处理历史后再创建。');
  loadCatalogPreset('repair');
  $('demo').checked=false;
  $('template').value='';
  $('task').value=result.task;
  correctionDraftInfo={source:result.source,initialTask:result.task};
  syncMode();show();
  configMessage('已创建独立定向修复草稿。请核对任务与选中材料；尚未运行模型，原记录保留。');
}
$('correction-clear').onclick=()=>{ if (!running && !activeRun()) { correctionDraftInfo=null;syncCorrectionOrigin(); } };
const deliveryPanel = createDeliveryPanel({ $, make, Option,
  storage:{ getItem:key=>localStorage.getItem(key), setItem:(key,value)=>localStorage.setItem(key,value) }, download, log, createCorrection });

(async () => {
  populatePresetPicker();
  try {
    if (location.protocol === 'file:') {
      $('connection').textContent = '静态预览：运行启动.cmd后访问 http://127.0.0.1:3000';
    } else {
      const response = await fetch('/api/config');
      if (!response.ok) throw Error('无法读取服务配置');
      const config = await response.json();
      backendCompatible =
        !needsBackendRestart(config) && config.customWorkflow === true && config.apiVersion >= 3;
      remoteBusy = !!config.busy;
      providerSettings = config.providers || providerSettings;
      populateProviders();
      $('provider').value = config.provider || 'qwen';
      updateProvider();
      await history();
      if (!backendCompatible) $('status').textContent = '后端版本过旧，请重启启动.cmd';
    }
    let saved, savedInvalid = false;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) saved = cleanConfig(JSON.parse(raw));
    } catch {
      savedInvalid = true;
    }
    // Old saved drafts take precedence; the API server's default is unchanged.
    // Merely opening the page never rewrites localStorage or history.
    writeConfig(saved || createPresetConfig(DEFAULT_PRESET_ID));
    if (saved) configMessage('已载入本机保存的编排。');
    else if (savedInvalid) configMessage('本机保存的旧编排无效；已打开默认标准草稿，未覆盖旧存档。', true);
    else configMessage('已载入推荐标准开发预设，可选择其他用途或自由编辑。');
    lock(false);
  } catch (e) {
    log('初始化失败：' + e.message);
    writeConfig(createPresetConfig(DEFAULT_PRESET_ID));
    lock(false);
  }
})();
