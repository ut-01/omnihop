// CSV formula injection: a scraped cell or header a spreadsheet would execute is prefixed
// with a single quote in every CSV writer. Plain signed numbers and JSON are untouched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { toCsv, toJson, createChunkedWriter, mergeAppendRecords } = require('../src/output');

const cell = (value) => toCsv([{ v: value }]).slice('v\r\n'.length, -2);

test('cells starting with = + - @ tab or CR are prefixed', () => {
  assert.strictEqual(cell('=1+1'), "'=1+1");
  assert.strictEqual(cell('+SUM(A1)'), "'+SUM(A1)");
  assert.strictEqual(cell('-2+3+cmd|x'), "'-2+3+cmd|x");
  assert.strictEqual(cell('@SUM(A1)'), "'@SUM(A1)");
  assert.strictEqual(cell('\t=1'), "'\t=1");
  assert.strictEqual(cell('\r=1'), '"\'\r=1"');
  assert.strictEqual(cell('=a,b'), '"\'=a,b"');
  assert.strictEqual(cell('-1,2)'), '"\'-1,2)"');
});

test('expressions that only look like numbers stay escaped', () => {
  for (const s of ['-2+3', '+1-1', '-$A$1', '-A1', '-1 -2', '+5%+A1', '-€', '-1*2', '-\n1', '- item', '+', '-(1)', '--1+2']) {
    assert.ok(cell(s).replace(/^"/, '').startsWith("'"), JSON.stringify(s));
  }
});

test('currency, decimal commas, space or dot grouping and bare dashes stay unchanged', () => {
  const plain = [
    '-$5.00', '+€3', '-£1,299.99', '-₹1,00,000', '- 5', '-1.234,56', '-0,5', '-1 234', '+1 555 123', '-1 234,50 €',
    '-12 %', '-US$4', '-CHF 5', '-5 kr', "-1'234.50", '-5,-', '-', '--', '---',
  ];
  for (const s of plain) assert.strictEqual(cell(s).replace(/^"|"$/g, ''), s, JSON.stringify(s));
});

test('plain numbers stay unchanged', () => {
  for (const n of ['+3', '-1.5%', '-42', '+0.5', '-.5', '-1e-5']) assert.strictEqual(cell(n), n);
  assert.strictEqual(cell('-2,977.86'), '"-2,977.86"');
  assert.strictEqual(cell('-1,00,000'), '"-1,00,000"');
  assert.strictEqual(cell(-7), '-7');
});

test('ordinary text is untouched', () => {
  for (const s of ['Item 1', '$10.00', 'a=b', 'x@y.com', '']) assert.strictEqual(cell(s), s);
});

test('headers are neutralised', () => {
  assert.strictEqual(toCsv([{ '=cmd': 'a' }]), "'=cmd\r\na\r\n");
});

test('the streaming chunk writer neutralises headers and cells in every chunk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-inj-'));
  try {
    const out = path.join(dir, 'o.csv');
    const writer = createChunkedWriter(out, 'csv', ['@h', 'n']);
    writer.writeChunk([{ '@h': '=1', n: '-5' }]);
    writer.writeChunk([{ '@h': '+x', n: '+5' }]);
    writer.close();
    assert.strictEqual(fs.readFileSync(out, 'utf8'), "'@h,n\r\n'=1,-5\r\n'+x,+5\r\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JSON output and dedupe keys use raw values', () => {
  const records = [{ v: '=1' }];
  assert.strictEqual(JSON.parse(toJson(records))[0].v, '=1');
  toCsv(records);
  assert.deepStrictEqual(records, [{ v: '=1' }]);
  assert.strictEqual(mergeAppendRecords(records, [{ v: '=1' }], ['v']).length, 1);
});
