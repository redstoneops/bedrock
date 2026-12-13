const fs = require("node:fs");
function read(file) {
	const map = new Map();
	if (!fs.existsSync(file)) return map;
	for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
		const { key, value } = JSON.parse(line);
		map.set(key, value);
	}
	return map;
}
function put(file, key, value) {
	fs.appendFileSync(file, JSON.stringify({ op: "put", key, value }) + "\n");
}
function remove(file, key) {
	fs.appendFileSync(file, JSON.stringify({ op: "remove", key }) + "\n");
}
module.exports = { read, put, remove };
