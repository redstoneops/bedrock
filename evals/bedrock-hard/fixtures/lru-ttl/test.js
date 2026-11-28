const assert = require("node:assert");
const Cache = require("./cache.js");
const c = new Cache({ capacity: 2 });
c.set("a", 1); c.set("b", 2); c.get("a"); c.set("c", 3);
assert.strictEqual(c.get("b"), undefined);
assert.strictEqual(c.get("a"), 1);
console.log("ok");
