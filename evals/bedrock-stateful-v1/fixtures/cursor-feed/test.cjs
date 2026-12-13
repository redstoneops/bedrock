const assert = require("node:assert/strict");
const test = require("node:test");
const readFeed = require("./feed.cjs");
test("reads consecutive pages", async () => {
	const pages = new Map([
		[null, { items: [{ id: "one" }], next: "p2" }],
		["p2", { items: [{ id: "two" }], next: null }],
	]);
	const result = await readFeed(async (cursor) => pages.get(cursor), 3);
	assert.deepEqual(result, [{ id: "one" }, { id: "two" }]);
});
