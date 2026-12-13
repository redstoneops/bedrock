const assert = require("node:assert/strict");
const test = require("node:test");
const createCache = require("./cache.cjs");
test("simultaneous callers share a load", async () => {
	let hits = 0;
	const cache = createCache(
		async () => ++hits,
		() => 10,
		5,
	);
	const a = cache.get("a"),
		b = cache.get("a");
	assert.deepEqual(await Promise.all([a, b]), [1, 1]);
	assert.equal(hits, 1);
});
