const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const openQueue = require("./queue.cjs");
const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "lease-test-"));
try {
	const q = openQueue(join(dir, "queue"));
	q.enqueue("build", 1);
	const ticket = q.claim("worker", 3, 2);
	assert.equal(q.claim("other", 4, 2), null);
	assert.deepEqual(q.claim("other", 6, 2), { id: "build", worker: "other", token: 2 });
	assert.equal(q.finish(ticket, 6), false);
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
