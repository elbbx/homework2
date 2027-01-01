import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
export const HISTORY_LIMIT = 30;
const limit = HISTORY_LIMIT;
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
export function summarizeRun({ id, provider, model, createdAt, task, status, demo }) {
  return { id, provider, model, createdAt, task: task.slice(0, 60), status, demo };
}
async function jsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
}
async function atomic(file, data) {
  const tmp = new URL(file.href + '.tmp');
  await writeFile(tmp, JSON.stringify(data));
  await rename(tmp, file);
}
export async function openHistory(root) {
  const dir = new URL('runs/', root);
  const index = new URL('history-index.json', root);
  const file = (id) => {
    if (!validId(id)) throw Error('运行 ID 无效');
    return new URL(id + '.json', dir);
  };
  await mkdir(dir, { recursive: true });
  const entries = await jsonFile(index);
  let list;
  if (entries === undefined) {
    // Leave the original history in place. Only switch to the new index once
    // every old checkpoint has been written successfully.
    const legacy = await jsonFile(new URL('history.json', root));
    if (legacy !== undefined && !Array.isArray(legacy)) throw Error('历史记录格式错误');
    list = (legacy ?? []).slice(0, limit);
    if (list.length) {
      for (const run of list) await atomic(file(run.id), run);
      await atomic(index, list.map(summarizeRun));
    }
  } else {
    if (!Array.isArray(entries)) throw Error('历史索引格式错误');
    list = await Promise.all(
      entries.slice(0, limit).map(async (e) => {
        const run = await jsonFile(file(e.id));
        if (!run || run.id !== e.id) throw Error('运行记录缺失或 ID 不匹配');
        return run;
      })
    );
  }
  for (const run of list) {
    if (run.status === 'running') {
      run.status = 'interrupted';
      run.error = '上次服务退出，选择历史记录可恢复';
      for (const entry of Object.values(run.nodeStates || {}))
        if (entry?.status === 'running') entry.status = 'interrupted';
    }
    if (
      run.status === 'failed' &&
      run.retryable === undefined &&
      /达到.*(?:轮数|轮审查上限)/.test(run.error || '')
    )
      run.retryable = false;
  }
  let queue = Promise.resolve();
  function save(state) {
    const snapshot = structuredClone(state);
    queue = queue
      .catch(() => {})
      .then(async () => {
        const all = [snapshot, ...list.filter((x) => x.id !== snapshot.id)];
        const next = all.slice(0, limit);
        await atomic(file(snapshot.id), snapshot);
        if (list[0]?.id !== snapshot.id || list[0]?.status !== snapshot.status)
          await atomic(index, next.map(summarizeRun));
        list = next;
        for (const expired of all.slice(limit))
          await unlink(file(expired.id)).catch((e) => {
            if (e.code !== 'ENOENT') console.warn('旧运行记录清理失败', e.code);
          });
      });
    return queue;
  }
  return {
    save,
    get list() {
      return list;
    },
    find: (id) => list.find((s) => s.id === id),
  };
}
