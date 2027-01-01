import { acceptanceKey, deliveryChoice, deliveryArtifact, fingerprintArtifact } from './delivery.mjs';

export const CORRECTION_TASK_LIMIT = 8000;
const sha = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

async function textSha(value) {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(hash)].map(n=>n.toString(16).padStart(2,'0')).join('');
}

export function correctionEligibility(snapshot, record) {
  if (!snapshot) return { ok:false, reason:'没有已识别、已绑定指纹的工程文件。' };
  if (snapshot.kind !== 'project') return { ok:false, reason:'此工件是方案文档，不适用于源码定向修复。请另建方案任务。' };
  if (!snapshot.files?.length) return { ok:false, reason:'工程尚无可提供的文件，不能建立来源绑定。' };
  if (record?.status !== 'failed' || record.attestation !== 'user-provided')
    return { ok:false, reason:'仅当前工件的已保存独立验收失败记录可以发起修复草稿。' };
  if (acceptanceKey(snapshot) !== acceptanceKey(record))
    return { ok:false, reason:'当前工件与已保存失败验收指纹不一致。' };
  return { ok:true, reason:'' };
}

export function feedbackText(record) {
  if (!record) return '';
  return ['以下为用户提供的外部验收记录，并非工作台自动测试：',
    '命令/操作：'+(record.command || '未记录'),
    '退出码：'+(record.exit ?? '未记录'),
    '通过 / 失败 / 未验证：'+[record.passed,record.failed,record.unverified].join(' / '),
    '失败结果与实际证据：'+(record.notes || '')].join('\n');
}

function fenceFor(content) {
  let length = 3;
  for (const match of content.matchAll(/\x60+/g)) length=Math.max(length,match[0].length+1);
  return '\x60'.repeat(length);
}

export async function correctionDraft({snapshot, artifact, record, selected, feedback, confirmed}) {
  const eligible=correctionEligibility(snapshot,record);
  if (!eligible.ok) throw Error(eligible.reason);
  if (!confirmed) throw Error('请先检查并确认选中的源码、失败反馈均不含密钥或无关内容。');
  if (typeof feedback !== 'string' || !feedback.trim()) throw Error('请填写并检查拟提交的实际失败反馈。');
  if (!Array.isArray(selected) || !selected.length) throw Error('请选择至少一个实际相关源文件。');
  if (selected.length > 128 || new Set(selected).size !== selected.length)
    throw Error('选择文件不应重复，也不得超过128个。');
  // Check both fingerprints again from the currently held artifact bytes.
  const actual=await fingerprintArtifact(artifact);
  if (acceptanceKey(actual) !== acceptanceKey(snapshot)) throw Error('源工程指纹已变化，不能继续使用旧失败记录。');
  const lookup=new Map(artifact.files.map(f=>[f.name,f]));
  const selectedSet=new Set(selected);
  if (selected.some(name=>!lookup.has(name))) throw Error('所选文件已变化，请重新选择。');
  const chosen=actual.files.filter(f=>selectedSet.has(f.name));
  const skipped=actual.files.filter(f=>!selectedSet.has(f.name));
  const completeSelection=skipped.length===0 && actual.omitted.length===0;
  const lines=[
    '请对以下外部验收失败的原工件进行独立的定向修复。仅根据我提供的实际证据定位问题，保持未受影响的行为和测试，不为了使测试通过而擅自修改正确的预期，不声称已执行测试。',
    '',
    '【来源信息】这是用户提供的验收失败记录，工作台未认证外部日志真实性。新的修复运行与原记录独立。',
    '来源运行 ID：'+actual.runId,
    '工件节点 / 版本：'+actual.source+' / '+(actual.version ?? '未记录'),
    '原工件清单 SHA-256：'+actual.manifestSha,
    '原始下载字节 SHA-256：'+actual.downloadSha,
    '用户失败记录时间：'+record.recordedAt,
    '',
    '【我确认的失败反馈及修复要求】',
    feedback.trim(),
    '',
    '【提供材料范围】选中 '+chosen.length+' / '+actual.files.length+' 个已识别文件。',
    completeSelection ? '已选择原下载包中的全部已识别文件；是否满足业务需求仍须独立验证。' :
      '材料不完整：未选择及原导出遗漏的文件未作为源码提供。不得凭空补写未知原文件；材料不足时，明确列出仍需我提供的文件或约束，不把部分工程伪装成完整可运行工程。',
    '未选择：'+(skipped.map(f=>f.name).join('；') || '无'),
    '原导出遗漏：'+(actual.omitted.map(f=>f.label+'：'+f.reason).join('；') || '无'),
    '',
    '【实际选中源文件】每项来自原下载包；文件内容为原提取文本。外层围栏用于传递文本，不代表新增文件。',
  ];
  for (const file of chosen) {
    const content=lookup.get(file.name).content;
    const fence=fenceFor(content);
    lines.push('', '文件：'+file.name+' · SHA-256 '+file.sha256+
      (content.endsWith('\n')?'':'（原内容无末尾换行；围栏前换行仅用于显示）'),
      fence+'text '+file.name+'\n'+content+(content.endsWith('\n')?'':'\n')+fence);
  }
  const task=lines.join('\n');
  if (task.length > CORRECTION_TASK_LIMIT)
    throw Error('草稿共 '+task.length+' 字符，超过现有 8000 字上限。未截断文件；请减少选中文件或精简反馈。');
  const source={
    schema:1, sourceRunId:actual.runId, source:actual.source, version:actual.version, kind:'project',
    manifestSha:actual.manifestSha, downloadSha:actual.downloadSha,
    failureRecordedAt:record.recordedAt, userReportedFailure:true,
    files:chosen.map(({name,sha256})=>({name,sha256})),
    completeSelection, taskSha:await textSha(task),
  };
  return {task,source};
}

// Called only for a fresh, explicitly submitted /api/run. This checks that the
// claimed project source and selected members actually match immutable history;
// it does not certify the truth of the user-supplied external failure or text.
export async function verifyCorrectionSource(state, raw, task) {
  if (!raw || raw.schema !== 1 || raw.kind !== 'project' || raw.userReportedFailure !== true ||
      typeof raw.sourceRunId !== 'string' || raw.sourceRunId !== state?.id ||
      typeof raw.source !== 'string' || !raw.source || !sha.test(raw.manifestSha || '') ||
      !sha.test(raw.downloadSha || '') || !sha.test(raw.taskSha || '') ||
      typeof raw.failureRecordedAt!=='string' || !Number.isFinite(Date.parse(raw.failureRecordedAt)) ||
      !Array.isArray(raw.files) || !raw.files.length || raw.files.length>128)
    throw Error('修复草稿来源记录无效或原运行不存在，请返回实际失败工件重新创建。');
  if (state.status==='running') throw Error('原运行仍在执行，不能绑定稳定工件。');
  const choice=deliveryChoice(state.config,raw.source);
  if (choice.selected!==raw.source || choice.kind!=='project')
    throw Error('当前来源节点不是所记录的工程交付节点。');
  const snapshot=await fingerprintArtifact(deliveryArtifact(state,state.config,choice));
  if (snapshot.version!==raw.version || snapshot.manifestSha!==raw.manifestSha || snapshot.downloadSha!==raw.downloadSha)
    throw Error('修复草稿来源工件版本或指纹已变化，请重新创建。');
  const lookup=new Map(snapshot.files.map(({name,sha256})=>[name,sha256]));
  const names=new Set();
  for (const file of raw.files) {
    if (typeof file?.name!=='string' || !sha.test(file.sha256 || '') ||
        lookup.get(file.name)!==file.sha256 || names.has(file.name))
      throw Error('修复草稿选中的文件与原工程指纹不匹配，请重新选择。');
    names.add(file.name);
  }
  return {
    schema:1,sourceRunId:state.id,source:snapshot.source,version:snapshot.version,kind:'project',
    manifestSha:snapshot.manifestSha,downloadSha:snapshot.downloadSha,
    failureRecordedAt:raw.failureRecordedAt,userReportedFailure:true,
    files:snapshot.files.filter(f=>names.has(f.name)).map(({name,sha256})=>({name,sha256})),
    completeSelection:names.size===snapshot.files.length && !snapshot.omitted.length,
    taskSha:raw.taskSha,taskEdited:await textSha(task)!==raw.taskSha,
  };
}
