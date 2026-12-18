const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process');
const R = require('../js/report-export.js');

test('crc32 matches the standard check value', () => {
  assert.strictEqual(R.crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('xlsx is a valid workbook with typed cells and safe sheet names', () => {
  const bytes = R.xlsx([
    { name: 'Summary', rows: [['Measure', 'Value'], ['People in', 12], ['Note', 'a < b & "c"'], ['Ünïcode', 'café ☕']] },
    { name: 'Events/log: [1]', rows: [['time', 'dir'], ['10:00', 'IN']] },
    { name: 'Summary', rows: [] },
  ]);
  const file = path.join(os.tmpdir(), `peguses-test-${process.pid}.xlsx`);
  fs.writeFileSync(file, bytes);
  // the zip reader checks every CRC; skip the deeper check if python is missing
  let out;
  try {
    out = execFileSync('python3', ['-c', `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
try:
    import openpyxl
except ImportError:
    print('noopenpyxl'); sys.exit()
wb = openpyxl.load_workbook(sys.argv[1])
s = wb['Summary']
print('|'.join(wb.sheetnames)); print(s['B2'].value + 1, s['B3'].value, s['A4'].value, s['B4'].value, s['A1'].font.b)
`, file]).toString().trim();
  } catch (e) { if (e.code === 'ENOENT') return; throw e; } finally { fs.unlinkSync(file); }
  if (out === 'noopenpyxl') return;
  const [names, cells] = out.split('\n');
  assert.strictEqual(names, 'Summary|Events log   1 |Summary_2');
  assert.strictEqual(cells, '13 a < b & "c" Ünïcode café ☕ True');
});

test('report page escapes text', () => {
  const html = R.pageHtml('T <x>', [{ heading: '<b>', kv: [['k', '<script>']], table: [['a'], ['<i>']] }]);
  assert.ok(!html.includes('<script>') && !html.includes('<i>') && html.includes('&lt;script&gt;'));
});
