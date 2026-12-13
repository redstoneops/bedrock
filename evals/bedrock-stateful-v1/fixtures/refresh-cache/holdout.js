const assert = require("node:assert/strict");
const createCache = require("./cache.cjs");
module.exports = async () => {
	let clock = 4;
	const jobs = [];
	const cache = createCache(
		(key) => new Promise((resolve, reject) => jobs.push({ key, resolve, reject })),
		() => clock,
		5,
	);
	const a = cache.get("a");
	clock = 15;
	const b = cache.get("b");
	const other = cache.get("a");
	assert.deepEqual(
		jobs.map((j) => j.key),
		["a", "b"],
	);
	jobs[1].resolve(false);
	jobs[0].resolve(null);
	assert.deepEqual(await Promise.all([a, b, other]), [null, false, null]);
	clock = 19;
	assert.equal(await cache.get("a"), null);
	assert.equal(await cache.get("b"), false);
	assert.equal(jobs.length, 2);
	clock = 20;
	const next = cache.get("a");
	assert.equal(jobs.length, 3);
	jobs[2].resolve(0);
	assert.equal(await next, 0);
	for (const rejectOld of [false, true]) {
		const key = "key-" + rejectOld;
		const old = cache.get(key);
		const first = jobs.at(-1);
		cache.invalidate(key);
		const fresh = cache.get(key);
		const second = jobs.at(-1);
		assert.notEqual(first, second);
		second.resolve("new");
		assert.equal(await fresh, "new");
		if (rejectOld) {
			const problem = new Error("slow failure");
			first.reject(problem);
			await assert.rejects(old, (e) => e === problem);
		} else {
			first.resolve("old");
			assert.equal(await old, "old");
		}
		const before = jobs.length;
		const cached = cache.get(key);
		assert.equal(jobs.length, before);
		assert.equal(await cached, "new");
		assert.equal(await cache.get("a"), 0);
	}
	for (const sync of [false, true]) {
		const error = new Error("once");
		let calls = 0;
		const flaky = createCache(
			() => {
				if (++calls > 1) return undefined;
				if (sync) throw error;
				return Promise.reject(error);
			},
			() => clock,
			2,
		);
		const rejected = flaky.get("a");
		assert.equal(typeof rejected?.then, "function");
		await assert.rejects(rejected, (e) => e === error);
		assert.equal(await flaky.get("a"), undefined);
		assert.equal(await flaky.get("a"), undefined);
		assert.equal(calls, 2);
		flaky.invalidate("a");
		await flaky.get("a");
		assert.equal(calls, 3);
	}
};
