import { presetReviewLabel } from './view-state.mjs';
import { metricLines } from './run-metrics.mjs';
export { metricLines, executionPreview, previewText, chooseVersionPair } from './run-metrics.mjs';

export function currentOutputs(s) {
  const outputs = { ...s.outputs };
  // Older saved runs may carry a decision or code from a different round.
  if (s.config?.kind !== 'custom')
    for (const id of ['code', 'review']) {
      const n = s.nodeStates?.[id];
      if (n?.round && (n.round !== s.round || n.status !== 'done')) delete outputs[id];
    }
  return outputs;
}
export function versions(s, id) {
  if (!Array.isArray(s.iterations)) return [];
  const custom = s.config?.kind === 'custom';
  const result = [];
  for (const item of s.iterations) {
    const text = custom
      ? item.node === id
        ? item.output
        : null
      : id === 'code'
        ? item.code
        : id === 'review'
          ? item.reviewOutput
          : null;
    if (text) result.push({ round: item.round, text });
  }
  return result;
}
// Bounded line diff. Avoid quadratic work for very long model output.
export function changes(before, after) {
  if (before === after) return '两版内容相同。';
  const a = before.split(/\r?\n/),
    b = after.split(/\r?\n/);
  let start = 0,
    end = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end])
    end++;
  const old = a.slice(start, a.length - end),
    next = b.slice(start, b.length - end);
  const lines = [];
  if (old.length * next.length > 500000 || Math.max(old.length, next.length) > 5000) {
    return [...old.map((x) => '- ' + x), ...next.map((x) => '+ ' + x)].join('\n');
  }
  const lengths = Array.from({ length: old.length + 1 }, () => new Uint16Array(next.length + 1));
  for (let i = old.length - 1; i >= 0; i--)
    for (let j = next.length - 1; j >= 0; j--)
      lengths[i][j] =
        old[i] === next[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
  let i = 0,
    j = 0;
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && old[i] === next[j]) {
      lines.push('  ' + old[i]);
      i++;
      j++;
    } else if (j === next.length || (i < old.length && lengths[i + 1][j] >= lengths[i][j + 1]))
      lines.push('- ' + old[i++]);
    else lines.push('+ ' + next[j++]);
  }
  return ['@@ 从第 ' + (start + 1) + ' 行开始 @@', ...lines].join('\n');
}

const extensions = {
  python: 'py',
  py: 'py',
  javascript: 'js',
  js: 'js',
  typescript: 'ts',
  ts: 'ts',
  html: 'html',
  css: 'css',
  json: 'json',
  bash: 'sh',
  sh: 'sh',
  sql: 'sql',
  java: 'java',
  cpp: 'cpp',
  c: 'c',
  go: 'go',
  rust: 'rs',
};
const namedExtensions = {
  markdown: ['md', 'markdown'],
  md: ['md', 'markdown'],
  ini: ['ini', 'cfg', 'conf'],
  toml: ['toml'],
  yaml: ['yaml', 'yml'],
  yml: ['yaml', 'yml'],
  csv: ['csv'],
  tsv: ['tsv'],
  xml: ['xml'],
  cfg: ['cfg', 'conf', 'ini'],
  conf: ['conf', 'cfg', 'ini'],
  properties: ['properties'],
};
const textLanguages = new Set(['', 'text', 'txt', 'plain', 'plaintext']);
const textExtensions = new Set([
  ...Object.values(extensions),
  ...Object.values(namedExtensions).flat(),
  'txt', 'log',
]);
const encoder = new TextEncoder();
const segmentChars = /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N} ._-]*$/u;
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function portablePath(path) {
  // All archive paths are relative, '/'-separated portable filenames.
  if (typeof path !== 'string' || !path || path.length > 4096) return false;
  return path.split('/').every((part) =>
    segmentChars.test(part) && !/[. ]$/.test(part) && !deviceName.test(part) &&
    encoder.encode(part).length <= 255
  );
}

const labelPrefix = /^(?:file(?:name)?|path|文件(?:名|路径)?|路径)\s*[:：=]\s*/iu;
const cleanLabel = (label) => label.trim().replace(/^[#*\s]+|[\s*：:]+$/gu, '');
function labelPath(label, fromFence, allowProse) {
  // Validate the whole candidate, not a matching suffix from an invalid path.
  const cleaned = cleanLabel(label);
  const text = cleaned.replace(labelPrefix, '');
  const quoted = text.match(/(?:^|[\s*=:：])(?:\x60([^\x60]+)\x60|"([^"]+)"|'([^']+)')$/u);
  const words = text.split(/\s+/u);
  const explicit = fromFence || labelPrefix.test(cleaned) || text === words[0];
  const raw = quoted?.[1] ?? quoted?.[2] ?? quoted?.[3] ??
    (explicit || /[\\/]/.test(words[0]) ? text : allowProse ? words.at(-1) : '');
  const path = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').normalize('NFC');
  return portablePath(path) && /\.[\p{L}\p{N}]+$/u.test(path) ? path : null;
}

const fileExtension = (path) => path?.split('/').at(-1).split('.').at(-1).toLowerCase();

// Scan whole fenced blocks, including unknown and incomplete ones. A shorter
// nested fence (e.g. a Bash example in a README) can never become a file.
function* fencedBlocks(text) {
  let open;
  for (const line of text.matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const [raw, marker, info] = line;
    if (!open) {
      const preceding = text.slice(0, line.index).trimEnd();
      const previous = preceding.slice(preceding.lastIndexOf('\n') + 1);
      open = { marker, info: info.trim(), start: line.index + raw.length, previous };
    } else if (
      marker[0] === open.marker[0] &&
      marker.length >= open.marker.length &&
      /^[ \t]*$/.test(info)
    ) {
      yield { ...open, content: text.slice(open.start, line.index), complete: true };
      open = undefined;
    }
  }
  if (open) yield { ...open, complete: false };
}


function pathRegistry() {
  const files = new Set(), dirs = new Set();
  return (path) => {
    const key = path.normalize('NFC').toLowerCase();
    if (files.has(key) || dirs.has(key)) return false;
    const parents = [];
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      const parent = key.slice(0, i);
      if (files.has(parent)) return false;
      parents.push(parent);
    }
    files.add(key);
    for (const parent of parents) dirs.add(parent);
    return true;
  };
}

export function needsCodeArchive(files) {
  return files.length > 1 || (files.length === 1 && files[0].name.includes('/'));
}

export function codeExport(s, tab) {
  const outputs = currentOutputs(s);
  const reviews = new Set(
    s.config?.kind === 'custom'
      ? s.config.nodes.filter((n) => n.type === 'review').map((n) => n.id)
      : ['review']
  );
  const ids = [...new Set([tab, 'code', ...Object.keys(outputs).reverse()])];
  for (const id of ids) {
    if (typeof outputs[id] !== 'string' || !outputs[id] || reviews.has(id)) continue;
    const reserve = pathRegistry(), files = [], omitted = [];
    const omit = (label, reason) => omitted.push({ label: label.slice(0, 180), reason });
    for (const block of fencedBlocks(outputs[id])) {
      const [, tag = '', fileLabel = ''] = /^([\w+-]+)(?:\s+(.*))?$/.exec(block.info) || [];
      const lang = tag.toLowerCase();
      const codeExtension = Object.hasOwn(extensions, lang) ? extensions[lang] : undefined;
      const labelled = Object.hasOwn(namedExtensions, lang) ? namedExtensions[lang] : undefined;
      const fromFence = Boolean(fileLabel.trim());
      const label = fileLabel.trim() || block.previous;
      const candidate = labelPath(label, fromFence, Boolean(codeExtension));
      const ext = fileExtension(candidate);
      const diagnosticLabel = candidate || (fromFence ? fileLabel.trim() : '');
      if (!block.complete) {
        if (diagnosticLabel || codeExtension) omit(diagnosticLabel || lang, '代码围栏未闭合');
        continue;
      }
      if (!codeExtension) {
        const supported = labelled ? labelled.includes(ext) : textLanguages.has(lang) && textExtensions.has(ext);
        // Non-code project files are only exported when explicitly named. An
        // unknown named format must be visible in the download diagnostics.
        if (!candidate || !supported) {
          if (diagnosticLabel) omit(diagnosticLabel, candidate ? '不支持的文件格式或语言' : '文件名无效');
          continue;
        }
        if (!reserve(candidate)) {
          omit(candidate, '完整路径重复或文件与目录冲突');
          continue;
        }
        files.push({ name: candidate, content: block.content });
        continue;
      }
      let name = ext === codeExtension ? candidate : null;
      if (!name || !reserve(name)) {
        let n = files.length + 1;
        do {
          name = 'generated-' + n++ + '.' + codeExtension;
        } while (!reserve(name));
      }
      files.push({ name, content: block.content });
    }
    if (files.length || omitted.length) return { files, omitted };
  }
  return { files: [], omitted: [] };
}

export function codeFiles(s, tab) {
  return codeExport(s, tab).files;
}


export function report(s, ids, names, metrics) {
  const out = currentOutputs(s),
    cfg = s.config;
  const lines = [
    '# Mini SE 工作流实验报告',
    '',
    '运行 ID　' + s.id,
    '模式　' + (s.demo ? '离线演示' : '真实模型调用'),
    '状态　' + s.status,
    '默认模型　' + s.provider + ' / ' + s.model,
  ];
  if (s.parentId) lines.push('来源运行　' + s.parentId + '，从 ' + s.rerunNode + ' 重新执行');
  if (s.correctionSource) {
    const source=s.correctionSource;
    lines.push('独立修复草稿来源（用户记录验收失败，不代表服务认证外部测试）：'+source.sourceRunId,
      '原节点 / 版本：'+source.source+' / '+(source.version??'未记录'),
      '原工件清单SHA-256：'+source.manifestSha,
      '原下载SHA-256：'+source.downloadSha,
      '创建草稿时选中：'+source.files.map(f=>f.name).join('；')+(source.completeSelection?'（已识别文件全部）':'（部分材料）'),
      source.taskEdited?'任务文本已编辑；来源仅描述创建时工件，非编辑后字节证明。':'任务文本与初创草稿匹配。');
  }
  const inheritedReviewLabel = presetReviewLabel(s);
  if (inheritedReviewLabel) lines.push(inheritedReviewLabel);
  if (s.error) lines.push('中断原因　' + s.error);
  lines.push('', '## 用户需求', s.task, '', '## 当前产物');
  for (const id of ids) {
    const node = s.nodeStates?.[id],
      model = s.executionModels?.[id];
    const round = cfg?.kind === 'custom' ? node?.round : ['review', 'code'].includes(id) ? s.round : null;
    lines.push(
      '',
      '### ' + names[id] + (round ? ' · 第 ' + round + ' 轮' : ''),
      model ? model.provider + ' / ' + model.model : '',
      out[id] || '本轮未完成'
    );
  }
  lines.push(
    '',
    '## 运行统计',
    metrics,
    ...metricLines(s).map((line) => '- ' + line),
    '',
    '## 交接与事件',
    '消息 ' + (s.messages?.length || 0) + ' 条，事件 ' + (s.events?.length || 0) + ' 条。'
  );
  for (const e of s.events || [])
    if (['loop', 'branch', 'retry', 'continuation', 'node-failed', 'http-attempt', 'http-response', 'http-token-usage'].includes(e.type))
      lines.push(
        '- ' +
          [
            e.time,
            e.agent,
            e.type,
            e.round ? '第 ' + e.round + ' 轮' : '',
            e.approved === true ? '通过' : e.approved === false ? '拒绝' : '',
            e.issues?.join('、'),
            e.error,
            e.type.startsWith('http-') ? '段 ' + e.segment + ' / 尝试 ' + e.attempt : '',
            e.type === 'http-response' ? 'HTTP ' + e.status : '',
          ]
            .filter(Boolean)
            .join(' · ')
      );
  lines.push(
    '',
    '## 编排配置',
    '```json',
    JSON.stringify(cfg, null, 2),
    '```',
    '',
    '## 验证说明',
    '生成的业务代码需独立执行验收。'
  );
  return lines.join('\n');
}
// ZIP store method, UTF-8 file names. No compression library or remote upload.
export function zipFiles(files) {
  const chunks = [],
    directory = [];
  let offset = 0;
  const reserve = pathRegistry();
  function record(size, signature) {
    const view = new DataView(new ArrayBuffer(size));
    view.setUint32(0, signature, true);
    return view;
  }
  for (const file of files) {
    const name = encoder.encode(file.name),
      data = encoder.encode(file.content);
    if (name.length > 65535 || !portablePath(file.name) || !reserve(file.name))
      throw Error('压缩包文件名无效');
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const header = record(30, 0x04034b50);
    header.setUint16(4, 20, true);
    header.setUint16(6, 0x800, true);
    header.setUint16(12, 33, true);
    header.setUint32(14, ~crc, true);
    header.setUint32(18, data.length, true);
    header.setUint32(22, data.length, true);
    header.setUint16(26, name.length, true);
    const entry = record(46, 0x02014b50);
    entry.setUint16(4, 20, true);
    new Uint8Array(entry.buffer).set(new Uint8Array(header.buffer, 4), 6);
    entry.setUint32(42, offset, true);
    chunks.push(header.buffer, name, data);
    directory.push(entry.buffer, name);
    offset += header.byteLength + name.length + data.length;
  }
  const end = record(22, 0x06054b50);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(
    12,
    directory.reduce((sum, x) => sum + x.byteLength, 0),
    true
  );
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...directory, end.buffer], { type: 'application/zip' });
}

export function executionTimeline(events = []) {
  const open = new Map(),
    items = [];
  for (const e of events) {
    const t = Date.parse(e.time);
    if (!Number.isFinite(t) || !e.agent) continue;
    if (e.type === 'start') {
      open.set(e.agent, { id: e.agent, round: e.round, start: t });
      continue;
    }
    if (!open.has(e.agent) || !['done', 'node-failed'].includes(e.type)) continue;
    const row = open.get(e.agent);
    open.delete(e.agent);
    items.push({ ...row, end: Math.max(t, row.start), failed: e.type === 'node-failed' });
  }
  return items.sort((a, b) => a.start - b.start);
}
