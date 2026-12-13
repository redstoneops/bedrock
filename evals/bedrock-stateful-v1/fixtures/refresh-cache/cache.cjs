module.exports = function createCache(load, now, ttl) {
	const entries = new Map();
	return {
		async get(key) {
			const existing = entries.get(key);
			if (existing && now() < existing.until) return existing.value;
			const value = await load(key);
			entries.set(key, { value, until: now() + ttl });
			return value;
		},
		invalidate(key) {
			entries.delete(key);
		},
	};
};
