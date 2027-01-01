import {
  deliveryChoice, currentNodeExport, deliveryArtifact, fingerprintArtifact,
  workflowLabel, reviewStatus, acceptanceLabel, readAcceptance, saveAcceptance, deliverySummary,
} from './delivery.mjs';
import { correctionEligibility, correctionDraft, feedbackText } from './correction-draft.mjs';

export function createDeliveryPanel({ $, make, Option, storage, download, log, createCorrection }) {
  let view, selected = '', selectedRun = '', signature, ready = null, pending = null, generation = 0;
  let stored = null, problem = '';
  let readyArtifact = null, correctionRevision = 0, correctionBusy = false, choices = [];
  const fields = ['status', 'method', 'command', 'exit', 'passed', 'failed', 'unverified', 'notes'];
  const field = name => $('accept-' + name);
  const text = (id, value) => { $(id).textContent = value; };
  const version = value => value === null || value === undefined ? '未记录版本' : '第 ' + value + ' 版';
  function controls(off) {
    $('delivery-download').disabled = off;
    $('delivery-download-top').disabled = off;
    $('accept-save').disabled = off;
    for (const key of fields) field(key).disabled = off;
  }
  function fill(record) {
    field('status').value = record?.status || 'unverified';
    field('method').value = record?.method || 'command';
    field('command').value = record?.command || '';
    field('exit').value = record?.exit ?? '';
    field('passed').value = record?.passed ?? 0;
    field('failed').value = record?.failed ?? 0;
    field('unverified').value = record?.unverified ?? 0;
    field('notes').value = record?.notes || '';
  }
  function verdict() {
    text('delivery-acceptance-state', acceptanceLabel(stored));
    $('delivery-acceptance-state').dataset.kind = stored?.status || 'unverified';
    text('accept-note', problem || (stored
      ? '已保存用户提供的验收记录：' + new Date(stored.recordedAt).toLocaleString()
      : '仅记录用户实际运行或外部验收结果；不要在这里粘贴 API Key 或其他密钥。'));
    $('accept-note').dataset.kind = problem ? 'error' : '';
  }
  function list(id, files, omitted, source, ver) {
    const entries = files.map(f => {
      const item = make('li', f.name + ' · ' + source + ' · ' + version(ver) +
        (f.bytes === undefined ? '' : ' · ' + f.bytes + ' B.'), 'delivery-file');
      if (f.sha256) item.title = 'SHA-256: ' + f.sha256;
      return item;
    });
    for (const f of omitted)
      entries.push(make('li', '遗漏：' + f.label + ' · ' + f.reason, 'delivery-omitted'));
    if (!entries.length) entries.push(make('li', '暂无文件。', 'small'));
    $(id).replaceChildren(...entries);
  }
  function correctionNote(message, error=false) {
    text('correction-note',message);$('correction-note').dataset.kind=error?'error':'';
  }
  function correctionInputsChanged() {
    correctionRevision++;
    $('correction-consent').checked=false;
    const selected=new Set(choices.filter(x=>x.checked).map(x=>x.value));
    const files=readyArtifact?.files.filter(f=>selected.has(f.name)) || [];
    $('correction-preview').value=files.map(f=>'文件：'+f.name+'\n'+f.content).join('\n\n');
    text('correction-selection','已选择 '+files.length+' / '+(readyArtifact?.files.length || 0)+' 个文件。'+
      (files.length && (files.length!==readyArtifact.files.length || readyArtifact.omitted.length)
        ? ' 仅部分材料已选；未提供文件将明确标记。' : ''));
  }
  function resetCorrection() {
    correctionRevision++;correctionBusy=false;choices=[];
    const eligible=correctionEligibility(ready,stored);
    $('correction-feedback').value=eligible.ok?feedbackText(stored):'';
    $('correction-feedback').disabled=!eligible.ok;
    $('correction-consent').checked=false;$('correction-consent').disabled=!eligible.ok;
    $('correction-create').disabled=!eligible.ok || typeof createCorrection!=='function';
    $('correction-preview').value='';
    text('correction-selection',eligible.ok?'请选择实际相关文件；默认没有选择。':'');
    const labels=[];
    if (eligible.ok) for (const file of ready.files) {
      const checkbox=make('input');checkbox.type='checkbox';checkbox.value=file.name;checkbox.checked=false;
      checkbox.dataset.correctionFile=file.name;checkbox.onchange=correctionInputsChanged;
      choices.push(checkbox);
      const label=make('label');label.append(checkbox,make('span',file.name+' · '+file.bytes+' B · '+file.sha256));
      labels.push(label);
    }
    // Replace the previous artifact's options, not merely hide them.
    $('correction-files').replaceChildren(...labels);
    correctionNote(eligible.ok?'仅创建可编辑修复草稿，不运行模型。源双指纹绑定已保留；请先下载原工程/报告留档。':eligible.reason);
  }
  function clear(reason) {
    signature = undefined;ready = null;readyArtifact = null;pending = null;stored = null;problem = '';
    resetCorrection();
    generation++;
    controls(true);fill(null);verdict();
    text('delivery-file-note', reason);
    text('delivery-manifest-hash', '—');
    text('delivery-download-hash', '—');
    text('delivery-download', '下载完整工程');
    text('delivery-download-top', '下载完整工程');
    list('delivery-files', [], [], '', null);
    $('delivery-file-note').dataset.kind = '';
  }
  function showCurrent(state, config, tab, unavailable) {
    const item = unavailable ? {source:'',files:[],omitted:[],version:null} : currentNodeExport(state,config,tab);
    const actual = item.source;
    text('delivery-current-source', actual
      ? '当前下载来源：' + actual + ' · ' + version(item.version) +
        (actual === tab ? '' : '（当前标签无可下载产物，按旧规则回退）')
      : '当前下载暂无可用产物。');
    list('delivery-current-files', item.files,item.omitted,actual,item.version);
    if (actual && actual !== tab) {
      const suffix = ' · 来源 ' + actual;
      if (!$('download').textContent.endsWith(suffix)) $('download').textContent += suffix;
      $('download').title = '当前标签无可下载产物，实际来源：' + actual +
        (item.omitted.length ? '；以下文件未导出：' + item.omitted.map(x=>x.label+'：'+x.reason).join('；') : '');
    }
  }
  function presentSnapshot(snapshot, artifact) {
    ready = snapshot;readyArtifact=artifact;
    list('delivery-files', snapshot.files, snapshot.omitted, snapshot.source, snapshot.version);
    text('delivery-manifest-hash', snapshot.manifestSha);
    text('delivery-download-hash', snapshot.downloadSha);
    const numbered = snapshot.files.some(f => /^generated-\d+\.[a-z0-9]+$/i.test(f.name));
    text('delivery-file-note', snapshot.omitted.length
      ? '工程有 ' + snapshot.omitted.length + ' 项遗漏，下载不完整。可以下载已识别文件，但不能标为完整验收通过。'
      : '已识别 ' + snapshot.files.length + ' 个文件，来源 ' + snapshot.source + ' · ' + version(snapshot.version) +
        (numbered ? '；存在编号文件，请核对名称及引用。' : '') + ' 独立验收仍需实际运行。');
    $('delivery-file-note').dataset.kind = snapshot.omitted.length ? 'error' : '';
    const caption = snapshot.omitted.length ? '下载已识别文件（不完整）' :
      snapshot.kind === 'plan' ? '下载完整方案' : '下载完整工程';
    text('delivery-download', caption);
    text('delivery-download-top', caption);
    try { stored = readAcceptance(storage, snapshot); problem = ''; }
    catch (e) { stored = null; problem = '本机验收记录读取失败：' + e.message; }
    fill(stored);verdict();controls(false);resetCorrection();
  }

  function render(next) {
    view = next;
    const { state, config, tab, running, invalid } = view;
    const activeConfig = state.config || config;
    const workflow = invalid ? '无效草稿' : workflowLabel(state, running);
    const review = invalid ? '未运行' : reviewStatus(state,activeConfig).label;
    text('delivery-workflow-state', workflow);
    text('delivery-review-state', review);
    const unavailable = invalid || running || !state.id;
    showCurrent(state,activeConfig,tab,unavailable);

    // No previous run's verification or chosen node may remain visible while editing.
    if (state.id !== selectedRun) { selectedRun = state.id || '';selected = ''; }
    const choice = deliveryChoice(activeConfig,selected);
    const picker = $('delivery-node');
    picker.replaceChildren(new Option('选择一个交付节点', ''), ...choice.candidates.map(n => new Option((n.name || n.id) + ' (' + n.id + ')',n.id)));
    picker.value = choice.selected;
    picker.disabled = unavailable || choice.automatic;
    text('delivery-node-note', choice.automatic
      ? '固定交付来源：' + choice.selected + '（不受当前产物标签影响）。'
      : '自定义工作流：请明确选择一个交付节点；此处不自动拼接多个节点的文件。');

    if (unavailable) {
      clear(invalid ? '草稿尚未有效。' : running ? '运行中，等待工件提交。' : '运行完成后显示工程清单。');
      return;
    }
    if (!choice.selected) { clear('尚未选择交付节点。');return; }
    const item = deliveryArtifact(state,activeConfig,choice);
    if (!item?.files.length) {
      clear(item?.omitted.length ? '交付节点无可导出文件。遗漏：' + item.omitted.map(x => x.label + '：' + x.reason).join('；') : '交付节点暂无可下载完整产物；不会回退到其他节点。');
      if (item?.omitted.length) {
        $('delivery-file-note').dataset.kind = 'error';
        list('delivery-files',item.files,item.omitted,item.source,item.version);
      }
      return;
    }
    const key = JSON.stringify([item.runId,item.source,item.version,item.kind,item.output]);
    if (key === signature) return; // keep a manually edited, unsaved form for the same artifact
    clear('正在计算工程文件与下载字节的 SHA-256…');
    signature = key;
    const id = generation;
    list('delivery-files',item.files,item.omitted,item.source,item.version);
    pending = fingerprintArtifact(item).then(snapshot => {
      if (generation !== id) return null;
      presentSnapshot(snapshot,item);
      return snapshot;
    }).catch(e => {
      if (generation !== id) return null;
      problem = '无法绑定工件指纹：' + e.message;
      text('delivery-file-note', problem);
      $('delivery-file-note').dataset.kind = 'error';
      verdict();
      return null;
    });
  }

  $('delivery-node').onchange = () => {
    selected = $('delivery-node').value;
    if (view) render(view);
  };
  $('delivery-download').onclick = () => {
    if (!ready || $('delivery-download').disabled) return;
    download(ready.blob, ready.downloadName, ready.blob.type);
    log('已请求下载 ' + (ready.kind === 'plan' ? '完整方案' : '交付工程') + '：' + ready.downloadName +
      (ready.omitted.length ? ' · 存在遗漏，请补齐后重新验收。' : ' · 请独立运行验收。'));
  };
  $('delivery-download-top').onclick = () => $('delivery-download').onclick();
  $('accept-save').onclick = () => {
    if (!ready || $('accept-save').disabled) return;
    try {
      const input = Object.fromEntries(fields.map(key => [key,field(key).value]));
      stored = saveAcceptance(storage,ready,input);
      problem = '';verdict();resetCorrection();
      log('已保存独立验收用户记录（本机浏览器）；实际程序未由工作台执行。');
    } catch (e) {
      problem = e.message;
      verdict();
    }
  };

  $('correction-feedback').oninput=correctionInputsChanged;
  $('correction-consent').onchange=()=>{correctionRevision++;};
  $('correction-create').onclick=async()=>{
    if (correctionBusy || !ready || !readyArtifact || $('correction-create').disabled) return;
    const id=generation, revision=correctionRevision;
    const record=stored, snapshot=ready, artifact=readyArtifact;
    const selected=choices.filter(x=>x.checked).map(x=>x.value);
    try {
      correctionBusy=true;$('correction-create').disabled=true;
      const saved=readAcceptance(storage,snapshot);
      if (!saved || JSON.stringify(saved)!==JSON.stringify(record))
        throw Error('失败验收记录已变化，请重新打开当前历史或重新保存验收。');
      const result=await correctionDraft({snapshot,artifact,record:saved,selected,
        feedback:$('correction-feedback').value,confirmed:$('correction-consent').checked});
      if (id!==generation) return;
      if (revision!==correctionRevision) throw Error('准备期间文件选择或反馈已变化，请重新确认后创建。');
      await createCorrection(result);
    } catch(e) {
      if (id===generation) correctionNote(e.message,true);
    } finally {
      if (id===generation) {
        correctionBusy=false;$('correction-create').disabled=!correctionEligibility(ready,stored).ok;
      }
    }
  };

  async function reportSection() {
    const id = generation;
    const workflow = view ? workflowLabel(view.state,view.running) : '未运行';
    const review = view ? reviewStatus(view.state,view.state.config || view.config).label : '未运行';
    try {
      if (pending) await pending;
      if (generation !== id) return deliverySummary({workflow,review,reason:'工件已切换，未附加其他运行的验收记录。'});
      return deliverySummary({workflow,review,snapshot:ready,record:stored,reason:$('delivery-file-note').textContent});
    } catch (e) {
      return deliverySummary({workflow,review,reason:'无法读取验收记录：'+e.message});
    }
  }
  return { render, reportSection };
}
