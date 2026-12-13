const assert = require('node:assert/strict');
const mapLimit = require('./pool.cjs');

async function verify() {
  let called = false;
  for (const cap of [0, -1, 1.5, NaN, Infinity, '2']) {
    await assert.rejects(mapLimit([1], cap, () => { called = true; }), RangeError);
  }
  assert.equal(called, false);
  assert.deepEqual(await mapLimit([], 2, () => 0), []);
  assert.deepEqual(await mapLimit([7, 7], 10, (item, i) => i + item), [7, 8]);

  const slots = Array.from({length: 4}, () => Promise.withResolvers());
  const started = Array.from({length: 4}, () => Promise.withResolvers());
  const order = [];
  const input = ['a','b','c','d'];
  const job = mapLimit(input, 2, (item, i) => {
    order.push([item,i]);
    started[i].resolve();
    return slots[i].promise;
  });
  await started[1].promise;
  assert.equal(order.length, 2);
  slots[1].resolve('B');
  await started[2].promise;
  assert.equal(order.length, 3);
  slots[2].resolve('C');
  await started[3].promise;
  slots[3].resolve('D');
  slots[0].resolve('A');
  assert.deepEqual(await job, ['A','B','C','D']);
  assert.deepEqual(order, [['a',0],['b',1],['c',2],['d',3]]);
  assert.deepEqual(input, ['a','b','c','d']);

  const error = new Error('upload failed');
  for (const sync of [true, false]) {
    const pending = Promise.withResolvers();
    const starts = [];
    const failed = mapLimit([0,1,2], 2, n => {
      starts.push(n);
      if (n === 0) return pending.promise;
      if (n === 1 && sync) throw error;
      return Promise.reject(error);
    });
    await assert.rejects(failed, failure => failure === error);
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(starts, [0,1]);
  }
}

process.exitCode = 1;
const guard = setTimeout(() => { throw new Error('unresolved queue'); }, 5000).unref();
verify().then(() => { clearTimeout(guard); process.exitCode = 0; });
