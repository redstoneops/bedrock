// new Cache({ capacity, ttlMs, now }) — an LRU cache with per-entry expiry.
// get(key) returns the value or undefined (expired entries count as absent and are removed),
// and marks the entry most recently used. set(key, value, ttlMs?) inserts or replaces,
// marks it most recently used, and evicts the least recently used entry when over capacity.
// has(key) does not change recency. size counts only live entries. delete(key) returns a boolean.
// `now` is an injectable clock (default Date.now).
class Cache {
	constructor({ capacity, ttlMs = Infinity, now = Date.now }) {
		this.map = new Map();
		this.capacity = capacity;
	}
	get(key) {
		return this.map.get(key);
	}
	set(key, value) {
		this.map.set(key, value);
	}
}
module.exports = Cache;
