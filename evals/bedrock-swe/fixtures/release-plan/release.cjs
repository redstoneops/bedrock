const fs = require('node:fs');
const plan = require('./planner.cjs');
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
console.log(JSON.stringify(plan(items)));
