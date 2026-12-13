const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const migrate = require("./migrate.cjs");
module.exports = async () => {
	const db = new DatabaseSync(":memory:");
	const version = () => db.prepare("PRAGMA user_version").get().user_version;
	const schema = () => db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all();
	const rows = (name) =>
		db
			.prepare("SELECT id,team,email,updated_at,enabled FROM " + name + " ORDER BY id")
			.all()
			.map((r) => Object.values(r));
	try {
		db.exec("CREATE TABLE misc (note TEXT); INSERT INTO misc VALUES ('preserve'); PRAGMA user_version=7");
		assert.throws(() => migrate(db), { code: "UNSUPPORTED_VERSION" });
		assert.equal(version(), 7);
		db.exec(
			"CREATE TABLE imports(id INTEGER PRIMARY KEY,team TEXT NOT NULL,email TEXT NOT NULL,updated_at INTEGER NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1))); PRAGMA user_version=1",
		);
		const insert = db.prepare("INSERT INTO imports VALUES (?,?,?,?,?)");
		insert.run(2, "red", " Blue@EXAMPLE.test ", 20, 1);
		insert.run(10, "red", "blue@example.test", 10, 1);
		insert.run(4, "Red", "blue@example.test", 3, 0);
		insert.run(7, "red", "BLUE@example.test", 20, 0);
		insert.run(8, "blue", " blue@example.test", 8, 1);
		insert.run(9, "blue", " o'hara@Demo.test  ", 7, 0);
		insert.run(30, "bad", "   ", 0, 1);
		const original = schema();
		const data = rows("imports");
		assert.throws(() => migrate(db), { code: "INVALID_EMAIL" });
		assert.equal(db.isTransaction, false);
		assert.equal(version(), 1);
		assert.deepEqual(schema(), original);
		assert.deepEqual(rows("imports"), data);
		db.exec("DELETE FROM imports WHERE id=30");
		migrate(db);
		assert.equal(db.isTransaction, false);
		assert.equal(version(), 2);
		assert.equal(db.prepare("SELECT note FROM misc").get().note, "preserve");
		assert.equal(
			schema().some((row) => row.name === "imports"),
			false,
		);
		assert.deepEqual(rows("contacts"), [
			[4, "Red", "blue@example.test", 3, 0],
			[7, "red", "blue@example.test", 20, 0],
			[8, "blue", "blue@example.test", 8, 1],
			[9, "blue", "o'hara@demo.test", 7, 0],
		]);
		const columns = db.prepare("PRAGMA table_info(contacts)").all();
		assert.equal(columns.length, 5);
		const types = Object.fromEntries(columns.map((c) => [c.name, c.type.toUpperCase()]));
		assert.deepEqual(types, {
			id: "INTEGER",
			team: "TEXT",
			email: "TEXT",
			updated_at: "INTEGER",
			enabled: "INTEGER",
		});
		const add = db.prepare("INSERT INTO contacts(id,team,email,updated_at,enabled) VALUES(?,?,?,?,?)");
		assert.throws(() => add.run(100, "blue", "blue@example.test", 2, 1));
		assert.throws(() => add.run(7, "other", "x", 3, 1));
		for (const inputs of [
			[null, "y", 4, 1],
			["z", null, 4, 1],
			["z", "y", null, 1],
			["z", "y", 4, null],
			["z", "y", 4, 2],
		]) {
			assert.throws(() => add.run(100, ...inputs));
		}
		add.run(100, "other", "XY", 1, 1);
		const edited = rows("contacts");
		migrate(db);
		assert.equal(version(), 2);
		assert.equal(db.isTransaction, false);
		assert.deepEqual(rows("contacts"), edited);
	} finally {
		db.close();
	}
};
