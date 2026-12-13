// Real CLI exercises. Use a fresh, local folder. The scorer stays outside it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
	options: {
		prepare: { type: "boolean" },
		judge: { type: "string" },
		run: { type: "string" },
		model: { type: "string" },
	},
	allowPositionals: true,
});
const [task] = positionals;
const available = ["events", "queue", "queue-first"];
if (
	positionals.length !== 1 ||
	!available.includes(task) ||
	[values.prepare, values.run, values.judge].filter(Boolean).length !== 1 ||
	Boolean(values.model) !== Boolean(values.run)
)
	throw new Error(
		"Choose events, queue or queue-first and one mode (--prepare | --judge FOLDER | --run BINARY --model PROVIDER/ID)",
	);
const events = task === "events";
const name = events ? "events" : "queue";
const stem = join(import.meta.dirname, "fixtures", name);
const source = events ? "events.mjs" : "queue.cjs";
const goal = task === "queue" ? "queue-v2.txt" : `${name}.txt`;
const judges = events ? ["events-judge.mjs"] : ["queue-judge.cjs", "race.cjs"];
const inputs = [source, goal, ...judges];
function digest() {
	const hash = createHash("sha256");
	for (const file of inputs) hash.update(JSON.stringify([file, readFileSync(join(stem, file), "utf8")]));
	return hash.digest("hex");
}
const taskDigest = digest();
const root = values.judge ? undefined : mkdtempSync(join(tmpdir(), "bedrock-field-"));
const cwd = root ? join(root, "workspace") : resolve(values.judge);
if (root) {
	mkdirSync(cwd);
	copyFileSync(join(stem, source), join(cwd, source));
	writeFileSync(join(root, "task.json"), JSON.stringify({ task, taskDigest }));
}
if (values.prepare) {
	console.log(cwd);
	process.exit(0);
}
if (!existsSync(join(cwd, source))) throw new Error(`Missing ${source} in ${cwd}`);
let cli;
if (values.run) {
	const binary = resolve(values.run);
	const temp = join(cwd, ".bedrock", "tmp");
	mkdirSync(temp, { recursive: true });
	const prompt = readFileSync(join(stem, goal), "utf8").trimEnd();
	const started = Date.now();
	const execution = spawnSync(
		binary,
		["--model", values.model, "--max-usd", "0.30", "--max-attempts", "1", "--turns", "20", prompt],
		{
			cwd,
			env: { ...process.env, TMPDIR: temp },
			encoding: "utf8",
			timeout: 600000,
			maxBuffer: 16 * 1024 * 1024,
			killSignal: "SIGKILL",
		},
	);
	const elapsedMs = Date.now() - started;
	if (execution.error && !execution.pid) throw execution.error;
	for (const stream of ["stdout", "stderr"])
		writeFileSync(join(root, `${stream}.log`), execution[stream] ?? "", { mode: 0o600 });
	cli = {
		requestedModel: values.model,
		elapsedMs,
		exit: execution.status,
		signal: execution.signal,
		error: execution.error?.code,
	};
}
function check(args, marker) {
	const result = spawnSync(process.execPath, args, {
		cwd,
		encoding: "utf8",
		timeout: 12000,
		killSignal: "SIGKILL",
		maxBuffer: 4 * 1024 * 1024,
		env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", TZ: "UTC", NO_COLOR: "1" },
	});
	const out = result.stdout ?? "";
	const passed = result.status === 0 && !result.error && marker.test(out);
	return { passed, exit: result.status, signal: result.signal, error: result.error?.code };
}
// A zero exit from a pending Promise without a completion marker is inconclusive.
const external = Object.fromEntries(
	judges.map((judge) => [
		judge,
		check([join(stem, judge)], judge === "race.cjs" ? /^simultaneous settlement passed$/m : /^\w+ holdout passed$/m),
	]),
);
const selfTests = check(["--test", "--test-timeout=5000"], /(?:^|\s)pass [1-9]\d*/m);
if (digest() !== taskDigest) throw new Error("Evaluator inputs changed during the run.");
const result = { task, taskDigest, cwd, cli, external, selfTests };
console.log(JSON.stringify(result, null, 2));
if (root) writeFileSync(join(root, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
if (!selfTests.passed || Object.values(external).some((v) => !v.passed) || (cli && cli.exit !== 0))
	process.exitCode = 1;
