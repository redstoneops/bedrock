const assert = require("node:assert/strict");
const readFeed = require("./feed.cjs");
module.exports = async () => {
	const a = Object.freeze({ id: "a", status: "original" });
	const b = Object.freeze({ id: "b" });
	const data = new Map([
		[null, { items: [a], next: "" }],
		["", { items: [], next: "last" }],
		["last", { items: [{ id: "a", status: "later" }, b, { id: "c" }], next: "last" }],
	]);
	for (const page of data.values()) {
		Object.freeze(page.items);
		Object.freeze(page);
	}
	const calls = [];
	const fetchPage = async (key) => {
		calls.push(key);
		assert.ok(calls.length <= 3, "repeated call");
		return data.get(key);
	};
	for (const bad of [-1, 1.5, "1", NaN, Infinity]) {
		await assert.rejects(async () => readFeed(fetchPage, bad), RangeError);
	}
	assert.deepEqual(await readFeed(fetchPage, 0), []);
	assert.deepEqual(calls, []);
	assert.deepEqual(await readFeed(fetchPage, 1), [a]);
	assert.deepEqual(calls, [null]);
	calls.length = 0;
	assert.deepEqual(await readFeed(fetchPage, 2), [a, b]);
	assert.deepEqual(calls, [null, "", "last"]);
	calls.length = 0;
	await assert.rejects(async () => readFeed(fetchPage, 4), { code: "CURSOR_LOOP" });
	assert.deepEqual(calls, [null, "", "last"]);
	const error = new Error("upstream");
	await assert.rejects(
		async () =>
			readFeed(async (key) => {
				if (key === null) return { items: [a], next: "bad" };
				throw error;
			}, 2),
		(value) => value === error,
	);
	const sequence = [{ id: "x" }, { id: "x", v: 2 }, { id: "y" }, { id: "x" }, { id: "z" }];
	for (let size = 1; size <= sequence.length; size++) {
		const chunks = [];
		for (let i = 0; i < sequence.length; i += size) chunks.push(sequence.slice(i, i + size));
		let n = 0;
		const result = await readFeed(async (token) => {
			assert.equal(token, n === 0 ? null : String(n));
			const items = chunks[n++];
			return { items, next: n === chunks.length ? null : String(n) };
		}, 10);
		assert.deepEqual(result, [sequence[0], sequence[2], sequence[4]]);
	}
};
