const assert = require('node:assert/strict');
const Decoder = require('./decoder.cjs');
const records = [{ city: 'São Paulo', status: '完成' }, null, 0, false, ['a\nb'], ''];
const source = Buffer.from(' \t\r\n' + records.map(value => JSON.stringify(value)).join('\r\n\n') + '\r\n');
for (let size = 1; size <= source.length; size++) {
  const decoder = new Decoder();
  let received = [];
  for (let i = 0; i < source.length; i += size) {
    const part = source.subarray(i, i + size);
    received.push(...decoder.push(part));
    const complete = source.subarray(0, i + size).toString().split('\n').slice(0, -1)
      .filter(row => row.trim()).length;
    assert.deepEqual(received, records.slice(0, complete));
  }
  assert.deepEqual(decoder.end(), []);
}
const fresh = new Decoder();
assert.deepEqual(fresh.push(Buffer.alloc(0)), []);
assert.deepEqual(fresh.push(Buffer.from('1\r\n\t\nfalse')), [1]);
assert.deepEqual(fresh.end(), [false]);
for (const ending of ['', '\n']) {
  const bad = new Decoder();
  bad.push(Buffer.from('1\r\n\n  \n'));
  assert.throws(() => {
    bad.push(Buffer.from('{"missing":' + ending));
    bad.end();
  }, error => error instanceof SyntaxError && error.lineNumber === 4);
}
