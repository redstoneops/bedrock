// Offline controls for the frozen stateful suite. No provider or mission is started.
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { type BenchTask, loadSuite } from "../src/bench.ts";
import { control as journal } from "./stateful/checkpoint-log.ts";
import { control as contacts } from "./stateful/contact-migration.ts";
import { control as feed } from "./stateful/cursor-feed.ts";
import { control as queue } from "./stateful/durable-leases.ts";
import { control as cache } from "./stateful/refresh-cache.ts";
import { control as stock } from "./stateful/stock-receipts.ts";

interface Control {
	file: string;
	reference: string;
	mutants: readonly (readonly [string, string, string])[];
}
const controls: Record<string, Control> = {
	"cursor-feed": feed,
	"stock-receipts": stock,
	"checkpoint-log": journal,
	"refresh-cache": cache,
	"contact-migration": contacts,
	"durable-leases": queue,
};
const suiteRoot = join(import.meta.dirname, "../../../evals/bedrock-stateful-v1");
export const manifest = loadSuite(join(suiteRoot, "suite.json"));

export function checkFrozenInputs() {
	const expected = readFileSync(join(suiteRoot, "SHA256SUMS"), "utf8");
	const paths = readdirSync(join(suiteRoot, "fixtures"), { recursive: true, withFileTypes: true })
		.filter((item) => item.isFile())
		.map((item) => relative(suiteRoot, join(item.parentPath, item.name)).split(sep).join("/"));
	paths.push("suite.json");
	const actual = paths
		.sort()
		.map((path) => {
			const digest = createHash("sha256")
				.update(readFileSync(join(suiteRoot, path)))
				.digest("hex");
			return `${digest}  ${path}\n`;
		})
		.join("");
	assert.equal(actual, expected, "The v1 tasks changed. Publish changed inputs as a separate revision.");
}

interface Trial {
	name: string;
	source?: string;
	visible: boolean;
	independent: boolean;
}
export function trials(task: BenchTask): Trial[] {
	const { reference, mutants } = controls[task.id];
	return [
		{ name: "broken", visible: false, independent: false },
		{ name: "reference", source: reference, visible: true, independent: true },
		...mutants.map(([name, before, after]) => {
			assert.equal(reference.split(before).length, 2, `${task.id} ${name} needs one precise edit`);
			assert.notEqual(before, after);
			return { name, source: reference.replace(before, () => after), visible: true, independent: false };
		}),
	];
}

function evaluate(cwd: string, command: string, expected: boolean, name: string) {
	const start = performance.now();
	const result = spawnSync("bash", ["-o", "pipefail", "-lc", command], {
		cwd,
		encoding: "utf8",
		timeout: 10000,
	});
	if (result.error) throw result.error;
	assert.ok(result.status !== null, `${name} did not exit normally`);
	assert.equal(result.status === 0, expected, `${name} exited ${result.status}\n${result.stdout}${result.stderr}`);
	return performance.now() - start;
}

export function checkTrial(task: BenchTask, trial: Trial) {
	const root = mkdtempSync(join(tmpdir(), "bedrock-stateful-"));
	try {
		const fixture = task.fixture!;
		const hidden = join(fixture, "holdout.js");
		cpSync(fixture, root, { recursive: true, filter: (source) => source !== hidden });
		if (trial.source !== undefined) writeFileSync(join(root, controls[task.id].file), trial.source);
		const name = `${task.id} / ${trial.name}`;
		assert.deepEqual(task.gate, ["node test.cjs"]);
		assert.equal(task.holdout?.length, 1);
		const visibleMs = evaluate(root, task.gate[0], trial.visible, `${name} / visible`);
		writeFileSync(join(root, "holdout.js"), readFileSync(hidden), { flag: "wx" });
		const hiddenMs = evaluate(root, task.holdout![0], trial.independent, `${name} / independent`);
		return { visibleMs, hiddenMs };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

export function checkCompletion(task: BenchTask) {
	const root = mkdtempSync(join(tmpdir(), "bedrock-stateful-completion-"));
	try {
		for (const code of ["new Promise(()=>{})", "process.exit(0)"]) {
			writeFileSync(join(root, "holdout.js"), `module.exports=async()=>${code};`);
			evaluate(root, task.holdout![0], false, `uncompleted evaluator ${code}`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	checkFrozenInputs();
	const commandNode = execFileSync("bash", ["-lc", "node --version"], { encoding: "utf8" }).trim();
	const started = performance.now();
	const rows = [];
	for (const task of manifest.tasks) {
		checkCompletion(task);
		const results = trials(task).map((trial) => checkTrial(task, trial));
		const median = (values: number[]) => {
			values.sort((a, b) => a - b);
			const midpoint = values.length / 2;
			return Math.round((values[Math.floor(midpoint)] + values[Math.ceil(midpoint) - 1]) / 2);
		};
		rows.push({
			id: task.id,
			mutants: results.length - 2,
			medianVisibleMs: median(results.map((result) => result.visibleMs)),
			medianIndependentMs: median(results.map((result) => result.hiddenMs)),
		});
	}
	console.log(
		JSON.stringify(
			{ runtime: process.version, commandNode, elapsedMs: Math.round(performance.now() - started), rows },
			null,
			2,
		),
	);
}
