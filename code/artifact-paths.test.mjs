import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as artifacts from './artifacts.mjs';

const fence = String.fromCharCode(96).repeat(3);
const source = (lang, code, title = '') => [fence + lang + (title ? ' ' + title : ''), code, fence].join('\n');
const filesFor = (markdown) => artifacts.codeFiles({ outputs: { code: markdown } }, 'code');

test('code labels retain relative directories and distinguish same-named modules', () => {
  const text = [
    '### **`north/price.py`**', source('python', 'VALUE = 10'),
    source('python', 'VALUE = 25', 'south/price.py'),
    '文件：`cart/__init__.py`', source('python', 'from .total import calc'),
    source('python', 'from north.price import VALUE', 'cart\\total.py'),
    source('python', 'print(35)', 'run.py'),
  ].join('\n');
  assert.deepEqual(filesFor(text), [
    { name: 'north/price.py', content: 'VALUE = 10\n' },
    { name: 'south/price.py', content: 'VALUE = 25\n' },
    { name: 'cart/__init__.py', content: 'from .total import calc\n' },
    { name: 'cart/total.py', content: 'from north.price import VALUE\n' },
    { name: 'run.py', content: 'print(35)\n' },
  ]);
});

test('explicitly named docs keep relative links; unnamed narrative Markdown is not a file', () => {
  const text = [
    source('markdown', '[Guide](docs/how-to.md)', 'README.md'),
    source('md', 'Run with python run_demo.py.', 'docs/how-to.md'),
    source('markdown', 'Additional narrative.'),
    source('python', 'print(3)', 'source files/helpers/sample.py'),
  ].join('\n');
  assert.deepEqual(filesFor(text).map(({ name }) => name),
    ['README.md', 'docs/how-to.md', 'source files/helpers/sample.py']);
});

test('single nested files use a ZIP; single top-level scripts remain plain downloads', () => {
  const nested = filesFor(source('python', 'print(1)', 'tools/demo.py'));
  const plain = filesFor(source('python', 'print(1)', 'demo.py'));
  assert.equal(artifacts.needsCodeArchive(nested), true);
  assert.equal(artifacts.needsCodeArchive(plain), false);
  assert.equal(artifacts.needsCodeArchive([...nested, ...plain]), true);
  assert.equal(artifacts.needsCodeArchive([]), false);
});

test('ZIP central and local entries keep their full UTF-8 names and independent payloads', async () => {
  const files = [
    { name: '图书/store.py', content: 'VALUE = "北"\n' },
    { name: 'books/store.py', content: 'VALUE = "南"\n' },
  ];
  const bytes = Buffer.from(await artifacts.zipFiles(files).arrayBuffer());
  // Walk the central directory; use each local-header offset to check the archived bytes.
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), files.length);
  let pos = bytes.readUInt32LE(end + 16);
  for (const { name, content } of files) {
    assert.equal(bytes.readUInt32LE(pos), 0x02014b50);
    assert.ok(bytes.readUInt16LE(pos + 8) & 0x800);
    const n = bytes.readUInt16LE(pos + 28);
    assert.equal(bytes.toString('utf8', pos + 46, pos + 46 + n), name);
    const local = bytes.readUInt32LE(pos + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.equal(bytes.toString('utf8', local + 30, local + 30 + n), name);
    const data = local + 30 + n + bytes.readUInt16LE(local + 28);
    assert.equal(bytes.toString('utf8', data, data + bytes.readUInt32LE(pos + 24)), content);
    pos += 46 + n + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
  }
  assert.equal(pos, end);
});

test('runtime floor covers the optional environment-file flag used by start and live tests', async () => {
  const { engines, scripts } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  assert.match(scripts.start, /--env-file-if-exists=\.env/);
  assert.match(scripts['test:live'], /--env-file-if-exists=\.env/);
  const [,major,minor] = /^>=(\d+)(?:\.(\d+))?(?:\.\d+)?$/.exec(engines.node) || [];
  assert.ok(+major > 22 || +major === 22 && +(minor || '0') >= 9, 'Node.js 22.9.0 or newer is required');
});
