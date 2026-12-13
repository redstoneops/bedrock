const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const openQueue = require("./queue.cjs");
module.exports = async () => {
	const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "lease-eval-"));
	const file = join(dir, "jobs");
	const restartClaim = (worker, now, ttl) => {
		const response = join(dir, "response.json");
		const program =
			'const q=require("./queue.cjs")(process.argv[1]);const result=q.claim(...JSON.parse(process.argv[2]));require("node:fs").writeFileSync(process.argv[3],JSON.stringify(result));';
		require("node:child_process").execFileSync(
			process.execPath,
			["-e", program, file, JSON.stringify([worker, now, ttl]), response],
			{ timeout: 3000 },
		);
		const result = JSON.parse(fs.readFileSync(response, "utf8"));
		fs.unlinkSync(response);
		return result;
	};
	const reload = () => {
		delete require.cache[require.resolve("./queue.cjs")];
		return require("./queue.cjs")(file);
	};
	try {
		const a = openQueue(file),
			b = openQueue(file);
		assert.equal(a.claim("empty", 0, 2), null);
		assert.equal(a.enqueue("later", -1), true);
		assert.equal(a.enqueue("z", 5), true);
		assert.equal(b.enqueue("a", 5), true);
		assert.equal(b.enqueue("later", 99), false);
		const first = restartClaim("unit", 2, 4);
		assert.deepEqual(first, { id: "z", worker: "unit", token: 1 });
		assert.equal(a.finish({ ...first, worker: "other" }, 3), false);
		assert.equal(b.finish({ id: "later", worker: "other", token: 0 }, 3), false);
		assert.equal(b.finish({ ...first, id: "unknown" }, 3), false);
		assert.equal(a.finish(first, 6), false);
		const next = b.claim("unit", 6, 3);
		assert.deepEqual(next, { id: "z", worker: "unit", token: 2 });
		assert.equal(reload().finish(first, 7), false);
		assert.equal(a.finish(next, 7), true);
		assert.equal(b.finish(next, 7), false);
		assert.equal(reload().enqueue("z", 99), false);
		const ticket = a.claim("two", 8, 2);
		assert.deepEqual(ticket, { id: "a", worker: "two", token: 1 });
		const other = reload().claim("two", 8, 1);
		assert.deepEqual(other, { id: "later", worker: "two", token: 1 });
		assert.equal(b.claim("three", 8, 1), null);
		const retry = reload().claim("three", 9, 4);
		assert.deepEqual(retry, { id: "later", worker: "three", token: 2 });
		assert.equal(b.finish(retry, 9), true);
		assert.equal(a.finish(ticket, 9), true);
		assert.equal(restartClaim("four", 15, 2), null);
		assert.equal(fs.existsSync(file), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
};
