module.exports = function openQueue(file) {
	const jobs = [];
	return {
		enqueue(id, priority) {
			jobs.push({ id, priority });
			return true;
		},
		claim(worker, now, ttl) {
			const next = jobs.shift();
			return next ? { id: next.id, worker, token: 1 } : null;
		},
		finish() {
			return true;
		},
	};
};
