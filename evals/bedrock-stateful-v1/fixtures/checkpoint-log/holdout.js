const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { read, put, remove } = require("./journal.cjs");
module.exports = async () => {
	const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "journal-eval-"));
	const file = join(dir, "events");
	const prefix = Buffer.from(' { "op":"put", "key":"地", "value":"🌐", "v":1 }\r\n');
	try {
		assert.deepEqual(read(file), new Map());
		assert.equal(fs.existsSync(file), false);
		for (const suffix of [Buffer.from('{"op":"put","key":"x","value":3}'), Buffer.from([0xf0, 0x9f])]) {
			const bytes = Buffer.concat([prefix, suffix]);
			fs.writeFileSync(file, bytes);
			const values = read(file);
			assert.deepEqual(values, new Map([["地", "🌐"]]));
			values.clear();
			assert.deepEqual(fs.readFileSync(file), bytes);
			put(file, "a\nb", null);
			const written = fs.readFileSync(file);
			assert.deepEqual(written.subarray(0, prefix.length), prefix);
			const lines = written.subarray(prefix.length).toString().split("\n");
			assert.equal(lines.length, 2);
			assert.equal(lines[1], "");
			const added = JSON.parse(lines[0]);
			assert.equal(added.op, "put");
			assert.equal(added.key, "a\nb");
			assert.equal(added.value, null);
			assert.deepEqual(
				read(file),
				new Map([
					["地", "🌐"],
					["a\nb", null],
				]),
			);
		}
		put(file, "地", false);
		put(file, "地", { value: [1, 2] });
		remove(file, "a\nb");
		remove(file, "missing");
		assert.deepEqual(read(file), new Map([["地", { value: [1, 2] }]]));
		fs.appendFileSync(file, '{"op":"remove","key":"地"}\n{"partial"');
		remove(file, "other");
		assert.deepEqual(read(file), new Map());
		const committed = fs.readFileSync(file, "utf8").split("\n");
		assert.equal(committed.length, 9);
		const removed = JSON.parse(committed[7]);
		assert.equal(removed.op, "remove");
		assert.equal(removed.key, "other");
		fs.writeFileSync(file, "partial");
		put(file, "ok", 5);
		assert.deepEqual(read(file), new Map([["ok", 5]]));
		for (const corrupt of [
			"",
			"not-json",
			"null",
			'{"op":"other","key":"x"}',
			'{"op":"put","key":"x"}',
			'{"op":"remove","key":""}',
			'{"op":"remove","key":2}',
		]) {
			const bytes = Buffer.concat([prefix, Buffer.from(corrupt + "\ninvalid\npartial")]);
			fs.writeFileSync(file, bytes);
			for (const action of [() => read(file), () => put(file, "b", 1), () => remove(file, "b")]) {
				assert.throws(action, { code: "BAD_RECORD", line: 2 });
				assert.deepEqual(fs.readFileSync(file), bytes);
			}
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
};
