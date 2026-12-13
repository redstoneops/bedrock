module.exports = function apply(db, events) {
	for (const { sku, delta } of events) {
		db.prepare("UPDATE stock SET qty=qty+? WHERE sku=?").run(delta, sku);
	}
	return { applied: events.length, skipped: 0 };
};
