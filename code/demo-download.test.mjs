import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createWorkflowServer } from './server-app.mjs';
import { codeFiles, currentOutputs, needsCodeArchive } from './artifacts.mjs';

const cases = [
  ['顺序离线演示', { parallelPlanning: false, reviewEnabled: false, maxRounds: 1, forceRevisionDemo: false }],
  ['增强离线演示（首轮审查拒绝）', { parallelPlanning: true, reviewEnabled: true, maxRounds: 2, forceRevisionDemo: true }],
];

for (const [label, options] of cases)
  test(label + '：说明中的 Python 入口与直接下载文件名一致', async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'homework2-demo-download-'));
    const server = await createWorkflowServer({
      storage: pathToFileURL(folder + '/'), env: {}, demoDelay: 2,
    });
    t.after(async () => {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      await rm(folder, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const config = await (await fetch(url + '/api/config')).json();
    const response = await fetch(url + '/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task: '用 Python 实现待办清单', demo: true,
        workflow: { ...config.workflow, ...options },
      }),
    });
    assert.equal(response.status, 200);
    const trace = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(trace.at(-1).type, 'completed');
    const { state } = trace.at(-1);
    assert.equal(state.status, 'completed');
    const saved = await (await fetch(url + '/api/history/' + state.id)).json();
    assert.equal(saved.outputs.code, state.outputs.code);
    assert.equal(saved.round, options.forceRevisionDemo ? 2 : 1);
    if (options.forceRevisionDemo) {
      assert.ok(trace.some((event) => event.type === 'loop'));
      assert.equal(saved.iterations.length, 2);
    }
    // Same artifact extraction and direct-file choice used by the Download Code button.
    // Enhanced runs can download from the final review tab, not just the code tab.
    const tab = options.reviewEnabled ? 'review' : 'code';
    const files = codeFiles(saved, tab);
    const text = currentOutputs(saved).code;
    const commandFile = text.match(/使用 python ([\w.-]+\.py) 运行/u)?.[1];
    assert.equal(commandFile, 'todo.py');
    assert.equal(files.length, 1);
    assert.equal(needsCodeArchive(files), false);
    assert.equal(files[0].name, commandFile, '下载文件名必须能直接使用固定说明中的运行命令');
    assert.match(files[0].content, /class Todo:/);
    if (options.forceRevisionDemo)
      for (const iteration of saved.iterations)
        assert.equal(codeFiles({ outputs: { code: iteration.code } }, 'code')[0].name, commandFile);
  });

test('对于实际未标注编号的其他 Python 围栏，保留 generated-* 降级命名', () => {
  const state = { outputs: { code: '# 示例\n```python\nprint(42)\n```' } };
  const files = codeFiles(state, 'code');
  assert.deepEqual(files, [{ name: 'generated-1.py', content: 'print(42)\n' }]);
  assert.equal(needsCodeArchive(files), false);
});
