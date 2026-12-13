const assert = require('node:assert/strict');
const Decoder = require('./decoder.cjs');
const decoder = new Decoder();
assert.deepEqual(decoder.push(Buffer.from('{"job":1}\n{"jo')), [{job: 1}]);
assert.deepEqual(decoder.push(Buffer.from('b":2}\n3')), [{job: 2}]);
assert.deepEqual(decoder.end(), [3]);
