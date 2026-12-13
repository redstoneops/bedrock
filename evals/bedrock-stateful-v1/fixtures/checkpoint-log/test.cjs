const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { read, put } = require("./journal.cjs");
const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "journal-test-"));
try {
	const file = join(dir, "log");
	fs.writeFileSync(file, '{"op":"put","key":"a","value":3}\n{"op":');
	assert.equal(read(file).get("a"), 3);
	put(file, "b", 4);
	assert.deepEqual(
		read(file),
		new Map([
			["a", 3],
			["b", 4],
		]),
	);
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
