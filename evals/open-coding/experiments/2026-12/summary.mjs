// Summarize the saved observations. No network, provider or workspace needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { paired } = JSON.parse(readFileSync(new URL("./trials.json", import.meta.url), "utf8"));
const seen = new Set();
const tasks = new Map();
for (const row of paired) {
	assert(!seen.has(row.run));
	seen.add(row.run);
	assert(["A", "D"].includes(row.arm));
	assert(row.turns <= 20 && row.turns >= 1);
	if (!tasks.has(row.task)) tasks.set(row.task, row.digest);
	assert.equal(row.digest, tasks.get(row.task));
	for (const field of ["returned", "tests", "external"]) assert.equal(typeof row[field], "boolean");
	for (const field of ["tokens", "usd", "seconds", "pre_edit"]) assert(Number.isFinite(row[field]) && row[field] >= 0);
}
function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
for (const arm of ["A", "D"]) {
	const rows = paired.filter((row) => row.arm === arm);
	for (const [task] of tasks) assert.equal(rows.filter((r) => r.task === task).length, 3);
	const med = (key) => median(rows.map((r) => r[key]));
	console.log(
		JSON.stringify({
			arm,
			runs: rows.length,
			external: rows.filter((r) => r.external).length,
			tests: rows.filter((r) => r.tests).length,
			returned: rows.filter((r) => r.returned).length,
			allThree: rows.filter((r) => r.external && r.tests && r.returned).length,
			actionsBeforeEdit: med("pre_edit"),
			tokens: med("tokens"),
			seconds: Number(med("seconds").toFixed(1)),
			totalUsd: Number(rows.reduce((sum, r) => sum + r.usd, 0).toFixed(6)),
		}),
	);
}
