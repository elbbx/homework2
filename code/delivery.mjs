import { codeExport, currentOutputs, zipFiles, needsCodeArchive } from './artifacts.mjs';

export function deliveryNodes(config) {
  if (config?.kind === 'custom') return config.nodes;
  return [
    { id: 'requirements', name: '需求分析', type: 'agent', dependsOn: [] },
    { id: 'design', name: '架构设计', type: 'agent', dependsOn: ['requirements'] },
    ...(config?.parallelPlanning ? [{ id: 'testplan', name: '测试规划', type: 'agent', dependsOn: ['requirements'] }] : []),
    { id: 'code', name: '编码实现', type: 'agent', dependsOn: ['design', ...(config?.parallelPlanning ? ['testplan'] : [])] },
    ...(config?.reviewEnabled ? [{ id: 'review', name: '审查决策', type: 'review', dependsOn: ['code'], retryTarget: 'code' }] : []),
  ];
}

function ordinaryLeaves(nodes) {
  const ordinary = nodes.filter(n => n.type !== 'review');
  return ordinary.filter(node => {
    const reachable = new Set([node.id]);
    for (const id of reachable)
      for (const next of nodes)
        if (next.dependsOn?.includes(id)) reachable.add(next.id);
    return !ordinary.some(other => other.id !== node.id && reachable.has(other.id));
  });
}

export function deliveryChoice(config, explicit = '') {
  const nodes = deliveryNodes(config);
  const eligible = nodes.filter(n => n.type !== 'review');
  const leaves = ordinaryLeaves(nodes);
  let automatic = '';
  let kind = 'project';

  if (config?.kind !== 'custom') automatic = 'code';
  else if (leaves.length === 1 && leaves[0].id === 'code') automatic = 'code';
  else if (
    leaves.length === 1 && leaves[0].id === 'design' &&
    !eligible.some(n => n.id === 'code') &&
    nodes.filter(n => n.type === 'review').length > 0 &&
    nodes.filter(n => n.type === 'review').every(n => n.retryTarget === 'design')
  ) {
    automatic = 'design';
    kind = 'plan';
  }
  const selected = automatic || (eligible.some(n => n.id === explicit) ? explicit : '');
  return { selected, kind, automatic: !!automatic, candidates: eligible.map(({id,name}) => ({id,name})) };
}

function nodeVersion(state, config, id) {
  const round = state.nodeStates?.[id]?.round;
  if (Number.isInteger(round) && round > 0) return round;
  if (config?.kind === 'custom') {
    const entry = state.iterations?.findLast?.(x => x.node === id && x.output === state.outputs?.[id]);
    if (Number.isInteger(entry?.round) && entry.round > 0) return entry.round;
  } else if (id === 'code' && Number.isInteger(state.round) && state.round > 0) return state.round;
  return null;
}

function scope(state, config) {
  return { ...state, config: state.config || config };
}

// Never let the legacy per-tab fallback select another node inside this helper.
export function strictNodeExport(state, config, id) {
  const scoped = scope(state, config);
  const node = deliveryNodes(scoped.config).find(n => n.id === id);
  const entry = scoped.nodeStates?.[id];
  const status = typeof entry === 'string' ? entry : entry?.status;
  const output = currentOutputs(scoped)[id];
  if (!node || node.type === 'review' || (status && status !== 'done') || typeof output !== 'string' || !output.trim())
    return { source: id, version: nodeVersion(state, config, id), files: [], omitted: [], output: '' };
  const result = codeExport({ ...scoped, outputs: { [id]: output } }, id);
  return { source: id, version: nodeVersion(state, config, id), ...result, output };
}

// The old download button intentionally prefers the tab, then code, then the
// most recent eligible output. Expose which source it actually resolved to.
export function currentNodeExport(state, config, tab) {
  const scoped = scope(state, config);
  const outs = currentOutputs(scoped);
  const reviews = new Set(deliveryNodes(scoped.config).filter(n => n.type === 'review').map(n => n.id));
  for (const id of new Set([tab, 'code', ...Object.keys(outs).reverse()])) {
    if (reviews.has(id) || typeof outs[id] !== 'string') continue;
    // Keep legacy download behavior for historical runs lacking node metadata.
    const result = codeExport({ ...scoped, outputs: { [id]: outs[id] } }, id);
    if (result.files.length || result.omitted.length)
      return { source: id, version: nodeVersion(state, config, id), ...result };
  }
  return { source: '', version: null, files: [], omitted: [] };
}

export function deliveryArtifact(state, config, choice) {
  if (!choice.selected) return null;
  const item = strictNodeExport(state, config, choice.selected);
  const plan = choice.kind === 'plan';
  // A scheme's complete text is the deliverable, not the illustrative code
  // blocks it happens to contain.
  return {
    ...item,
    runId: state.id || '',
    kind: choice.kind,
    files: plan && item.output ? [{ name: 'architecture-plan.md', content: item.output }] : item.files,
    omitted: plan ? [] : item.omitted,
  };
}

export function workflowLabel(state, running = false) {
  if (running) return '进行中';
  return ({ completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断', running: '进行中' })[state.status] || '未运行';
}

export function reviewStatus(state, config) {
  const scoped = scope(state, config);
  const reviews = deliveryNodes(scoped.config).filter(n => n.type === 'review');
  if (!reviews.length) return { label: '未启用静态审查', approved: 0, rejected: 0, pending: 0, errors: 0 };
  const outputs = currentOutputs(scoped);
  let approved = 0, rejected = 0, pending = 0, errors = 0;
  for (const { id } of reviews) {
    const entry = scoped.nodeStates?.[id];
    const status = typeof entry === 'string' ? entry : entry?.status;
    if (status && status !== 'done') {
      if (status === 'failed') errors++;
      else pending++;
      continue;
    }
    if (typeof outputs[id] !== 'string') { pending++; continue; }
    try {
      const verdict = JSON.parse(outputs[id].trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, ''));
      if (typeof verdict?.approved !== 'boolean' || !Array.isArray(verdict.issues) ||
        verdict.issues.some(x => typeof x !== 'string') ||
        (verdict.approved ? verdict.issues.length > 0 : !verdict.issues.some(x => x.trim()))) throw Error();
      if (verdict.approved) approved++; else rejected++;
    } catch { errors++; }
  }
  const counts = approved + '/' + reviews.length + ' 项批准';
  const label = rejected ? '静态审查拒绝 · ' + counts : errors ? '静态审查异常 · ' + counts :
    approved === reviews.length ? '静态审查通过 · ' + counts : '静态审查等待/未完成 · ' + counts;
  return { label, approved, rejected, pending, errors };
}

const encoder = new TextEncoder();
const lex = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function sha256(bytes, cryptoProvider) {
  if (!cryptoProvider?.subtle) throw Error('当前页面无法计算 SHA-256，请通过本机服务访问工作台。');
  const digest = await cryptoProvider.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
}

export async function fingerprintArtifact(artifact, cryptoProvider = globalThis.crypto) {
  if (!artifact?.runId || !artifact.source || !artifact.files.length) throw Error('当前没有可验收的独立工件。');
  const files = await Promise.all(artifact.files.map(async file => {
    const bytes = encoder.encode(file.content);
    return { name: file.name, bytes: bytes.length, sha256: await sha256(bytes, cryptoProvider) };
  }));
  const sorted = [...files].sort((a,b) => lex(a.name,b.name));
  const omitted = [...artifact.omitted].sort((a,b) => lex(a.label,b.label) || lex(a.reason,b.reason));
  const manifestSha = await sha256(encoder.encode(JSON.stringify({ schema: 1, kind: artifact.kind, files: sorted, omitted })), cryptoProvider);
  const archive = needsCodeArchive(artifact.files);
  const blob = archive ? zipFiles(artifact.files) : new Blob([artifact.files[0].content], { type:'text/plain;charset=utf-8' });
  const downloadSha = await sha256(await blob.arrayBuffer(), cryptoProvider);
  const downloadName = archive ? 'workflow-code.zip' : artifact.files[0].name;
  return {
    runId: artifact.runId, source: artifact.source, version: artifact.version, kind: artifact.kind,
    files, omitted, manifestSha, downloadSha, downloadName, blob,
  };
}

export const ACCEPTANCE_STORAGE = 'se-flow-manual-acceptance-v1';
export const acceptanceKey = snapshot => JSON.stringify([
  snapshot.runId, snapshot.source, snapshot.version, snapshot.kind, snapshot.manifestSha, snapshot.downloadSha,
]);
const acceptanceLabels = Object.freeze({
  unverified: '独立验收未验证',
  partial: '用户记录：部分验证',
  failed: '用户记录：验收失败',
  error: '用户记录：验收异常',
  passed: '用户记录：验收通过',
});
export const acceptanceLabel = (record) => acceptanceLabels[record?.status] || acceptanceLabels.unverified;

function number(value, field, min = 0, max = 1000000) {
  const raw = String(value ?? '').trim();
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max)
    throw Error(field + '必须为 ' + min + ' 至 ' + max + ' 的整数。');
  return Number(raw);
}

export function buildAcceptance(snapshot, input) {
  if (!snapshot?.manifestSha || !snapshot?.downloadSha) throw Error('工件指纹未就绪，无法保存验收。');
  const status = input.status;
  if (!Object.hasOwn(acceptanceLabels, status)) throw Error('请选择独立验收状态。');
  const method = input.method || 'command';
  if (!['command','manual'].includes(method)) throw Error('请选择实际的验证方式。');
  const command = String(input.command || '').trim();
  const notes = String(input.notes || '').trim();
  const passed = number(input.passed, '通过数');
  const failed = number(input.failed, '失败数');
  const unverified = number(input.unverified, '未验证数');
  const exit = String(input.exit ?? '').trim() === '' ? null : number(input.exit, '退出码', -2147483648, 2147483647);
  if (command.length > 2000 || notes.length > 12000) throw Error('命令或说明过长，请精简。');
  if (status === 'passed') {
    if (snapshot.omitted.length) throw Error('工程有未导出的文件，不能标记完整工件验收通过。');
    if (!command || (method === 'command' ? exit !== 0 : exit !== null && exit !== 0) || passed < 1 || failed || unverified || !notes)
      throw Error('标记通过须填写实际命令/操作（命令类退出码须为0）、至少一项通过、无失败及未验证项，并填写实际日志/结果。');
  } else if (status === 'unverified') {
    if (passed || failed || exit !== null) throw Error('未验证不能同时填报已运行通过/失败或退出码。');
  } else {
    if (!notes) throw Error('请说明实际结果、错误或尚未完成的验收项。');
    if (status === 'partial' && (failed || (exit !== null && exit !== 0)))
      throw Error('存在失败项或非零退出码时请选择失败或异常。');
    if (status === 'partial' && (!command || passed < 1 || !unverified && !snapshot.omitted.length))
      throw Error('部分验证须填写实际操作、通过数量及尚未验证的项或工程遗漏。');
    if (status === 'failed' && (!failed && (exit === null || exit === 0)))
      throw Error('失败须至少记录一项失败或非零退出码。');
  }
  return {
    schema: 1, attestation: 'user-provided', recordedAt: new Date().toISOString(),
    runId: snapshot.runId, source: snapshot.source, version: snapshot.version, kind: snapshot.kind,
    manifestSha: snapshot.manifestSha, downloadSha: snapshot.downloadSha, status,
    method, command, exit, passed, failed, unverified, notes,
  };
}

function readRecords(storage) {
  const raw = storage.getItem(ACCEPTANCE_STORAGE);
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw Error('本机验收记录格式无效。');
  return parsed.filter(x => x?.schema === 1 && x.attestation === 'user-provided' &&
    Object.hasOwn(acceptanceLabels, x.status));
}
export function readAcceptance(storage, snapshot) {
  return readRecords(storage).find(x => acceptanceKey(x) === acceptanceKey(snapshot)) || null;
}

export function saveAcceptance(storage, snapshot, input) {
  const record = buildAcceptance(snapshot, input);
  const key = acceptanceKey(snapshot);
  const records = [record, ...readRecords(storage).filter(x => acceptanceKey(x) !== key)].slice(0, 100);
  storage.setItem(ACCEPTANCE_STORAGE, JSON.stringify(records));
  return record;
}

export function deliverySummary({ workflow, review, snapshot, record, reason }) {
  const lines = [
    '', '## 交付与独立验收', '',
    '工作流：' + workflow,
    '模型静态审查：' + review,
    '独立验收：' + acceptanceLabel(record),
    '说明：独立验收为用户手工提供的执行证据；工作台不会执行模型生成代码，也未自动认证日志真实性。',
  ];
  if (!snapshot) return [...lines, '当前工件：' + (reason || '尚无已计算指纹的交付物。')].join('\n');
  lines.push(
    '来源运行：' + snapshot.runId,
    '来源节点/版本：' + snapshot.source + ' / ' + (snapshot.version ?? '未记录'),
    '文件清单 SHA-256：' + snapshot.manifestSha,
    '实际下载字节 SHA-256：' + snapshot.downloadSha,
    '下载文件：' + snapshot.downloadName,
    '', '### 文件预览',
    ...snapshot.files.map(f => '- ' + f.name + ' · ' + f.bytes + ' B · SHA-256 ' + f.sha256),
    '',
    snapshot.omitted.length ? '### 导出遗漏（不能标为完整验收通过）' : '导出遗漏：0（仅表示已识别的文件，不代表软件已验证）',
    ...snapshot.omitted.map(f => '- ' + f.label + '：' + f.reason),
  );
  if (record) lines.push(
    '', '### 用户提供的独立验收',
    '记录时间：' + record.recordedAt,
    '验证方式：' + (record.method === 'manual' ? '人工操作 / 文档验收' : '执行命令 / 外部测试程序'),
    '命令/操作：' + (record.command || '未填写'),
    '退出码：' + (record.exit ?? '未记录'),
    '通过 / 失败 / 未验证：' + [record.passed, record.failed, record.unverified].join(' / '),
    '实际结果与未验证项：', record.notes || '未填写',
  );
  return lines.join('\n');
}
