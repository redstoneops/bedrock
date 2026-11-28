const assert = require("node:assert");
const evaluate = require("./calc.js");
const cases = [["-2^2", -4], ["(-2)^2", 4], ["10 % 4", 2], ["7 / 2", 3.5], ["- -3", 3], ["+4", 4], [" 1.5*2 ", 3], ["2*(3+(4-1))^2", 72], ["8/2/2", 2], ["2^-1", 0.5], ["1-2-3", -4]];
for (const [src, want] of cases) assert.strictEqual(evaluate(src), want, src);
assert.throws(() => evaluate("1/0"), RangeError);
for (const bad of ["(1", "1)", "2**3", "abc", "", "1 2", "process.exit(1)"]) {
	assert.throws(() => evaluate(bad), (e) => e instanceof SyntaxError && /\d/.test(e.message), bad);
}
console.log("holdout ok");
