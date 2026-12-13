const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const input = JSON.stringify([{name:'app',deps:['lib']},{name:'lib',deps:[]}]);
const run = spawnSync(process.execPath, ['release.cjs'], { encoding: 'utf8', input });
assert.equal(run.status, 0);
assert.deepEqual(JSON.parse(run.stdout), ['lib', 'app']);
