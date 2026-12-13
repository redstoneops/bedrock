// Offline walkthrough for a source checkout. The fixtures are deliberately tiny
// so we can isolate the turn cap and an independent false-completion verdict.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dirname, "../../cli/src/main.ts");
const root = mkdtempSync(join(tmpdir(), "bedrock-replay-"));
const cwd = join(root, "project");
mkdirSync(cwd);
console.log(`Project ${cwd}`);

function save(name, data) {
	const file = join(cwd, name);
	writeFileSync(file, JSON.stringify(data, null, 2));
	return file;
}

function lab(args, expected, script) {
	const result = spawnSync(process.execPath, ["--conditions=bedrock-source", cli, "lab", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, HOME: root, BEDROCK_HOME: join(root, "home"), BEDROCK_SCRIPT: script },
	});
	if (result.status !== expected) throw new Error(result.error?.message ?? `${result.stdout}\n${result.stderr}`);
	return result;
}

save("tasks.json", {
	name: "turns",
	description: "Record two tiny policies on disjoint tasks",
	tasks: [
		{
			id: "sum",
			tags: ["search"],
			goal: "Store 20+22 in sum.txt",
			gate: ["test -f sum.txt"],
			holdout: ["grep -qx 42 sum.txt"],
		},
		{
			id: "label",
			tags: ["reserved"],
			goal: "Normalize RED_STONE to kebab case in label.txt",
			gate: ["test -f label.txt"],
			holdout: ["grep -qx red-stone label.txt"],
		},
	],
	holdoutTasks: ["label"],
});

function record(tag, turns, wrong = false) {
	const [path, content] =
		tag === "search" ? ["sum.txt", "42\n"] : ["label.txt", wrong ? "red_stone\n" : "red-stone\n"];
	const script = save(`steps-${tag}-${turns}${wrong ? "-wrong" : ""}.json`, [
		{ tools: [{ name: "ls", args: { path: "." } }] },
		{ tools: [{ name: "write", args: { path, content } }] },
		{ tools: [{ name: "finish", args: { summary: `Updated ${path}`, checks: [], unverified: [] } }] },
	]);
	const { stdout } = lab(
		[
			"run",
			"tasks.json",
			"--tags",
			tag,
			"--max-attempts",
			"1",
			"--parallel",
			"1",
			"--no-web",
			"--turns",
			String(turns),
		],
		turns === 1 || wrong ? 1 : 0,
		script,
	);
	const id = stdout.match(/^saved: .*[/\\](run_[a-zA-Z0-9_-]+)$/m)?.[1];
	if (!id) throw new Error(`Expected a saved run in ${stdout}`);
	console.log(`${tag}, turn cap ${turns}${wrong ? ", wrong result" : ""}  ${id}`);
	return id;
}

const baseSearch = record("search", 1);
const nextSearch = record("search", 4);
const base = { id: "one", search: baseSearch, promotion: record("reserved", 1) };
const next = { id: "four", search: nextSearch, promotion: record("reserved", 4) };

function replay(name, before, after, status) {
	save(name, { base: before, rounds: [[after]], holdoutThreshold: 1 });
	const { stdout, stderr } = lab(["replay", name], status);
	console.log(`\nbedrock lab replay ${name} (exit ${status})\n${stdout || stderr}`);
}

const wrong = record("reserved", 4, true);
replay("replay.json", base, next, 0);
replay("rejected.json", base, { ...next, promotion: wrong }, 1);
replay("invalid.json", { ...base, promotion: next.promotion }, { ...next, promotion: base.promotion }, 2);
