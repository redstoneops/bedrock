// Checkpoint identities contain digests only. Provider secrets and local paths
// must never become part of a checkpoint descriptor.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { BedrockConfig } from "@bedrock/protocol";
import type { BenchTask, RunRecord, RunSuiteOptions, TaskRunner } from "./bench.ts";

export interface CheckpointIdentity {
	suite: string;
	settings: string;
	runner: string;
}

type Descriptor = (config: BedrockConfig) => unknown;
const descriptors = new WeakMap<TaskRunner, Descriptor>();
export function describeRunner(runner: TaskRunner, descriptor: Descriptor): void {
	descriptors.set(runner, descriptor);
}

export function runnerSettings(runner: TaskRunner, config: BedrockConfig) {
	return descriptors.get(runner)?.(config);
}

function digest(value: unknown): string {
	const encoded = JSON.stringify(value, (_key, item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		return Object.fromEntries(
			Object.keys(item)
				.sort()
				.map((key) => [key, item[key]]),
		);
	});
	return createHash("sha256").update(encoded).digest("hex");
}

function withinRoot(path: string): boolean {
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

// Hash every staged byte, including holdout.js and files ignored by Git. The
// runner excludes the fixture's root history. Setup effects outside the fixture
// and custom runner closures need a version supplied by the caller.
function treeDigest(root: string, codeExtension?: string): string {
	const tree: unknown[] = [];
	const visit = (parent: string) => {
		for (const name of readdirSync(join(root, parent)).sort()) {
			if (!parent && name === ".git") continue;
			const path = join(parent, name);
			const file = join(root, path);
			const stat = lstatSync(file);
			if (stat.isDirectory()) {
				tree.push([path, "directory"]);
				visit(path);
			} else if (stat.isFile()) {
				if (codeExtension && (!name.endsWith(codeExtension) || name.endsWith(".d.ts"))) continue;
				tree.push([path, stat.mode & 0o111, createHash("sha256").update(readFileSync(file)).digest("hex")]);
			} else if (stat.isSymbolicLink()) {
				const target = relative(realpathSync(root), realpathSync(file));
				if (!withinRoot(target) || target.split(sep)[0] === ".git")
					throw new Error("checkpointing requires fixture links to stay inside the staged files");
				tree.push([path, "link", target]);
			} else throw new Error("checkpointing requires regular fixture files");
		}
	};
	visit("");
	return digest(tree);
}

// Local source builds often keep the same package version across changes.
// Include the executable Bedrock dependency tree in the runner identity.
function harnessDigest(): string {
	const source = import.meta.filename.endsWith(".ts");
	const packages = new Map<string, string>();
	const visit = (manifest: string) => {
		const data = JSON.parse(readFileSync(manifest, "utf8")) as {
			name: string;
			version: string;
			dependencies?: Record<string, string>;
		};
		if (packages.has(data.name)) return;
		const code = treeDigest(join(dirname(manifest), source ? "src" : "dist"), source ? ".ts" : ".js");
		packages.set(data.name, digest([data.version, data.dependencies, code]));
		const resolve = createRequire(manifest).resolve;
		for (const name of Object.keys(data.dependencies ?? {}).sort()) {
			if (name.startsWith("@bedrock/")) visit(resolve(`${name}/package.json`));
		}
	};
	visit(join(import.meta.dirname, "..", "package.json"));
	return digest([...packages]);
}

export function bindRun(
	options: RunSuiteOptions,
	tasks: BenchTask[],
	plan: NonNullable<RunRecord["plan"]>,
	runnerId: string,
) {
	if (typeof runnerId !== "string" || !runnerId.trim()) throw new Error("checkpointing requires a stable runnerId");
	const { stateDir: _state, ...config } = options.config;
	const fixtures = new Map<string, string>();
	for (const { fixture } of tasks) {
		if (!fixture || fixtures.has(fixture)) continue;
		if (options.checkpoint && withinRoot(relative(fixture, options.checkpoint.runsDir)))
			throw new Error("store lab runs outside the fixture so checkpoint writes cannot change the task");
		fixtures.set(fixture, treeDigest(fixture));
	}
	const jobs = tasks.map(({ fixture, source, ...task }) => ({
		...task,
		source: source?.kind,
		fixture: fixture ? fixtures.get(fixture) : undefined,
	}));
	const implementation = Function.prototype.toString.call(options.runner);
	const harness = harnessDigest();
	const runner = () =>
		digest({ runnerId, implementation, descriptor: runnerSettings(options.runner, options.config), harness });
	const identity: CheckpointIdentity = {
		suite: digest({ name: options.suite.name, jobs, reserved: plan.reserved }),
		settings: digest({
			config,
			variant: options.variant ?? "default",
			attempts: plan.attemptsPerTask,
			runtime: plan.runtime,
		}),
		runner: runner(),
	};
	return {
		identity,
		// Keep the cost proportional to the active fixture. Checking every task
		// again around every repeat would make a long suite quadratic.
		assertCurrent(task: BenchTask) {
			if (task.fixture && treeDigest(task.fixture) !== fixtures.get(task.fixture))
				throw new Error(`${task.id}: fixture or evaluator changed during the run`);
			if (descriptors.has(options.runner) && runner() !== identity.runner)
				throw new Error(`${task.id}: runner settings changed during the run`);
		},
	};
}
