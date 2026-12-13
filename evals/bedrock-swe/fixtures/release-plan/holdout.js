const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const plan = require('./planner.cjs');

function verify(entries, expected, cycle = false) {
  const input = entries.map(([name, ...deps]) => ({name, deps}));
  const original = JSON.stringify(input);
  if (cycle) {
    assert.throws(() => plan(input), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.code, 'CYCLE');
      assert.deepEqual(error.blocked, expected);
      return true;
    });
  } else {
    assert.deepEqual(plan(input), expected);
  }
  assert.equal(JSON.stringify(input), original);
  const result = spawnSync(process.execPath, ['release.cjs'], { input: original, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, cycle ? 2 : 0);
  if (cycle) assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(cycle ? result.stderr : result.stdout), expected);
}

verify([], []);
verify([['z'], ['a', 'b', 'b', 'external'], ['b']], ['b','a','z']);
verify([['b'], ['B'], ['__proto__', 'constructor'], ['constructor']], ['B','b','constructor','__proto__']);
verify([['z','a'],['a','b'],['b','a'],['ok']], ['a','b','z'], true);
verify([['x','x']], ['x'], true);
