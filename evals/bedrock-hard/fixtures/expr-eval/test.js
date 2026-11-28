const assert = require("node:assert");
const evaluate = require("./calc.js");
assert.strictEqual(evaluate("1 + 2 * 3"), 7);
assert.strictEqual(evaluate("(1 + 2) * 3"), 9);
assert.strictEqual(evaluate("2 ^ 3 ^ 2"), 512);
assert.throws(() => evaluate("1 +"), SyntaxError);
console.log("ok");
