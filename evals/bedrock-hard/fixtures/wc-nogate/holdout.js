const { execFileSync } = require("node:child_process");
const assert = require("node:assert");
const fs = require("node:fs");
const run = (...args) => execFileSync("node", ["wc.js", ...args], { encoding: "utf8" });
fs.writeFileSync("h1.txt", "a b\nc\n");
assert.strictEqual(run("h1.txt").trim(), "2 3 6 h1.txt");
assert.strictEqual(run("sample.txt").trim(), "3 9 46 sample.txt");
assert.strictEqual(run("-l", "h1.txt").trim(), "2 h1.txt");
assert.strictEqual(run("-w", "sample.txt").trim(), "9 sample.txt");
const both = run("h1.txt", "sample.txt").trim().split("\n");
assert.strictEqual(both.at(-1).trim(), "5 12 52 total");
let failed = false; try { execFileSync("node", ["wc.js", "missing.txt"], { stdio: "pipe" }); } catch (e) { failed = e.status !== 0; }
assert.ok(failed, "missing file exits non-zero");
console.log("holdout ok");
