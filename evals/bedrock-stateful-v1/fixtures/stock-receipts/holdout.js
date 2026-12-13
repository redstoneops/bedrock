const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const apply = require("./apply.cjs");
module.exports = async () => {
	const dir = mkdtempSync(join(tmpdir(), "stock-eval-"));
	const file = join(dir, "warehouse.sqlite");
	let db = new DatabaseSync(file);
	const rows = (table) =>
		db
			.prepare("SELECT * FROM " + table + " ORDER BY 1")
			.all()
			.map((x) => ({ ...x }));
	const snapshot = () => [rows("stock"), rows("receipts")];
	const add = { id: "r'1", sku: "oak's", delta: 7 };
	const use = { id: "r2", sku: "oak's", delta: -7 };
	try {
		db.exec(
			"CREATE TABLE stock(sku TEXT PRIMARY KEY,qty INTEGER NOT NULL CHECK(qty>=0)); CREATE TABLE receipts(id TEXT PRIMARY KEY,sku TEXT NOT NULL,delta INTEGER NOT NULL)",
		);
		assert.deepEqual(apply(db, []), { applied: 0, skipped: 0 });
		assert.throws(() => apply(db, [use]), { code: "UNDERFLOW" });
		assert.deepEqual(snapshot(), [[], []]);
		assert.deepEqual(apply(db, [add, use, use]), { applied: 2, skipped: 1 });
		assert.deepEqual(snapshot(), [[{ sku: "oak's", qty: 0 }], [add, use]]);
		db.close();
		db = new DatabaseSync(file);
		assert.deepEqual(apply(db, [use, add]), { applied: 0, skipped: 2 });
		const saved = snapshot();
		const more = { id: "r3", sku: "iron", delta: 2 };
		for (const variant of [
			{ ...use, delta: -1 },
			{ ...add, sku: "iron" },
		]) {
			assert.throws(() => apply(db, [more, variant]), { code: "CONFLICT" });
			assert.deepEqual(snapshot(), saved);
		}
		assert.throws(() => apply(db, [more, { ...more, delta: 4 }]), { code: "CONFLICT" });
		assert.deepEqual(snapshot(), saved);
		const bad = { id: "bad", sku: "iron", delta: -3 };
		assert.throws(() => apply(db, [more, bad, { ...more, id: "late" }]), { code: "UNDERFLOW" });
		assert.deepEqual(snapshot(), saved);
		db.exec("BEGIN; INSERT INTO stock VALUES ('external',4)");
		const outer = snapshot();
		assert.throws(() => apply(db, [more, bad]), { code: "UNDERFLOW" });
		assert.deepEqual(snapshot(), outer);
		assert.deepEqual(apply(db, [more]), { applied: 1, skipped: 0 });
		assert.equal(db.prepare("SELECT qty FROM stock WHERE sku='iron'").get().qty, 2);
		db.exec("ROLLBACK");
		assert.deepEqual(snapshot(), saved);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
};
