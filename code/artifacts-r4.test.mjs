
import test from 'node:test';
import assert from 'node:assert/strict';
import * as artifacts from './artifacts.mjs';

const mark = String.fromCharCode(96);
const fenced = (tag, body, length = 3, closeLength = length, char = mark) =>
  [char.repeat(length) + tag, body, char.repeat(closeLength)].join('\n');
const state = (...rows) => ({ outputs: { code: rows.join('\n') } });

test('explicitly named ordinary project configurations retain exact names and content', () => {
  const rows = [
    ['python app.py', 'print("ok")'],
    ['ini config/settings.ini', '[books]\ncount=6'],
    ['text requirements.txt', '# no dependencies'],
    ['toml project/config.toml', '[project]\nname="books"'],
    ['yaml config/setup.yml', 'books: 6'],
    ['yml config/extra.yaml', 'author: 小王'],
    ['csv data/books.csv', 'name,count\nA,6'],
    ['xml data/books.xml', '<books />'],
    ['plaintext docs/help.txt', 'Useful notes'],
    ['', 'environment=dev'],
  ];
  const blocks = rows.map(([tag, body], i) => i === rows.length - 1
    ? '文件：\x60config/local.conf\x60\n' + fenced(tag, body)
    : fenced(tag, body));
  const expected = rows.map(([tag, body], i) => ({
    name: i === rows.length - 1 ? 'config/local.conf' : tag.split(' ')[1], content: body + '\n',
  }));
  assert.deepEqual(artifacts.codeFiles(state(...blocks), 'code'), expected);
});

test('four-or-more-character Markdown fences retain nested examples instead of extracting them', () => {
  const inner = '# Run\n' + fenced('bash', 'python app.py') + '\n' +
    fenced('python example.py', 'print("example")', 4) + '\nDone';
  const files = artifacts.codeFiles(state(
    fenced('python app.py', 'print("run")'),
    fenced('markdown README.md', inner, 5, 6),
    fenced('md docs/guide.md', fenced('sh', 'python ../app.py'), 4, 4, '~'),
  ), 'code');
  assert.deepEqual(files, [
    { name:'app.py', content:'print("run")\n' },
    { name:'README.md', content:inner+'\n' },
    { name:'docs/guide.md', content:fenced('sh','python ../app.py')+'\n' },
  ]);
});

test('mixed line endings, blank lines, trailing spaces and nested shorter fences are byte-preserved', () => {
  const inner = '# 标题\r\n' + mark.repeat(3) + 'bash\r\npython main.py  \r\n' + mark.repeat(3) + '\r\n\r\n';
  const text = '  ' + mark.repeat(4) + 'markdown docs/guide.md\r\n' + inner +
    '  ' + mark.repeat(4) + ' \r\n' + fenced('python main.py', 'print(1)');
  const files=artifacts.codeFiles(state(text),'code');
  assert.deepEqual(files, [
    { name:'docs/guide.md', content:inner },{name:'main.py',content:'print(1)\n'},
  ]);
});

test('unnamed prose is skipped and explicitly named unsupported artifacts are reported, not generated', () => {
  const result=artifacts.codeExport(state(
    fenced('python main.py', 'print(1)'),
    fenced('text', 'This is narrative'),
    fenced('markdown', 'This is also narrative'),
    '### Explanation about notes.txt\n' + fenced('text', 'This is a discussion, not a named file'),
    fenced('mermaid', 'graph TD'),
    fenced('text assets/design.custom', 'unrecognized named payload'),
    fenced('xyz assets/sample.xyz', 'unknown format'),
  ), 'code');
  assert.deepEqual(result.files,[{name:'main.py',content:'print(1)\n'}]);
  assert.equal(result.omitted.length,2);
  assert.deepEqual(result.omitted.map(x=>x.label),['assets/design.custom','assets/sample.xyz']);
});

test('a named truncated fence reports the incomplete block and never exports its contents or inner example', () => {
  const incomplete=mark.repeat(4)+'markdown README.md\n'+fenced('bash','python app.py');
  const result=artifacts.codeExport(state(fenced('python app.py','print(1)'),incomplete),'code');
  assert.deepEqual(result.files,[{name:'app.py',content:'print(1)\n'}]);
  assert.equal(result.omitted.length,1);
  assert.equal(result.omitted[0].label,'README.md');
  assert.match(result.omitted[0].reason,/未闭合/);
});

test('explicitly named unsupported selected output is diagnosed without silently substituting another node', () => {
  const result=artifacts.codeExport({outputs:{code:fenced('python old.py','print(1)'), assets:fenced('text notes.custom','n')}},'assets');
  assert.deepEqual(result.files,[]);
  assert.equal(result.omitted[0].label,'notes.custom');
});

test('existing code naming fallback and duplicate handling remain unchanged; named docs preserve ZIP directories', () => {
  const result=artifacts.codeExport(state(fenced('python x.py','print(1)'),fenced('python x.py','print(2)'),
    fenced('python','print(3)'),fenced('md docs/readme.md','Hello')), 'code');
  assert.deepEqual(result.files.map(x=>x.name),['x.py','generated-2.py','generated-3.py','docs/readme.md']);
  assert.deepEqual(result.omitted,[]);
  assert.deepEqual(artifacts.codeFiles(state(fenced('python x.py','print(1)')), 'code'),[{name:'x.py',content:'print(1)\n'}]);
});
