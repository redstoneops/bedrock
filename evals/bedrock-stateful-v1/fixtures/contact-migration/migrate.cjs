module.exports = function migrate(db) {
	db.exec("ALTER TABLE imports RENAME TO contacts; PRAGMA user_version=2");
};
