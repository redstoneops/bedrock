const assert = require('node:assert/strict');
const mapLimit = require('./pool.cjs');

async function check() {
  let running = 0;
  let peak = 0;
  const output = await mapLimit([1, 2, 3], 2, async value => {
    running++;
    peak = Math.max(peak, running);
    await Promise.resolve();
    running--;
    return value * 2;
  });
  assert.equal(peak, 2);
  assert.deepEqual(output, [2, 4, 6]);
}
process.exitCode = 1;
check().then(() => { process.exitCode = 0; });
