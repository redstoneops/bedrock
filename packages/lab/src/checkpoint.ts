import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { AttemptResult, RunRecord } from "./bench.ts";
import type { CheckpointIdentity } from "./identity.ts";
import { TaskInputChanged, validateInputs, validateTrial } from "./trials.ts";

export interface PendingRun {
	runId: string;
	startedAt: string;
	reusable: number;
	total: number;
}

export interface CheckpointOptions {
	runsDir: string;
	/** Version any custom runner inputs that cannot be derived from its code. */
	runnerId: string;
	/** true requires exactly one compatible pending run. An ID selects a specific one. */
	resume?: boolean | string;
	/** Stop between trials, preserving any just-finished verdict. */
	signal?: AbortSignal;
	onOpen?: (progress: PendingRun) => void | Promise<void>;
}

export class LabInterrupted extends Error {
	override name = "LabInterrupted";
	readonly progress: PendingRun;

	constructor(progress: PendingRun) {
		super(`lab run ${progress.runId} interrupted (${progress.reusable}/${progress.total} reusable)`);
		this.progress = progress;
	}
}

type Plan = NonNullable<RunRecord["plan"]>;
interface Header extends Omit<PendingRun, "reusable"> {
	version: 1;
	identity: CheckpointIdentity;
}
interface Slot {
	result?: AttemptResult;
	observerError?: string;
}

export function atomicWrite(path: string, text: string): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, text, { flag: "wx", mode: 0o600, flush: true });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function checksum(binding: unknown, data: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify([binding, data]))
		.digest("hex");
}

function write(path: string, binding: unknown, data: unknown): void {
	atomicWrite(path, JSON.stringify({ data, checksum: checksum(binding, data) }));
}

function read<T>(path: string, binding: unknown): T {
	const text = readFileSync(path, "utf8");
	try {
		const saved = JSON.parse(text);
		if (saved?.checksum === checksum(binding, saved?.data)) return saved.data;
	} catch {
		// Avoid including fragments of a trial or tool output in a parse diagnostic.
	}
	throw new Error("damaged lab checkpoint or mismatched attempt");
}

function headerAt(dir: string, runId: string): Header {
	const header = read<Header>(join(dir, "manifest.json"), runId);
	if (
		header?.version !== 1 ||
		header.runId !== runId ||
		!Number.isFinite(Date.parse(header.startedAt)) ||
		!Number.isSafeInteger(header.total) ||
		header.total <= 0 ||
		![header.identity?.suite, header.identity?.settings, header.identity?.runner].every((key) =>
			/^[a-f0-9]{64}$/.test(key),
		)
	)
		throw new Error("invalid lab checkpoint metadata");
	return header;
}

function reusable(result: AttemptResult): boolean {
	validateTrial(result);
	if (result.inputs !== undefined) validateInputs(result);
	return result.error === undefined && result.finalState !== "cancelled" && result.evaluation?.kind === "holdout";
}

function rememberDigest(digests: Map<string, string | undefined>, trial: AttemptResult): void {
	const digest = trial.inputs?.taskDigest;
	if (digests.has(trial.taskId) && digest !== digests.get(trial.taskId)) throw new TaskInputChanged(trial.taskId);
	digests.set(trial.taskId, digest);
}

// Validate the entire prefix before running a single new trial. Even a negative
// verdict must occupy its original repeat, or best@k would get a free redraw.
function readSlots(dir: string, header: Header, plan?: Plan) {
	const digests = new Map<string, string | undefined>();
	const slots = new Map<number, Slot>();
	const names = readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "manifest.json");
	for (const name of names) {
		const index = Number(name.slice(0, -5));
		if (
			!Number.isSafeInteger(index) ||
			index < 0 ||
			index >= header.total ||
			index >= names.length ||
			name !== `${index}.json`
		)
			throw new Error("invalid or missing lab checkpoint slot");
		const slot = read<Slot>(join(dir, name), [header, index]);
		const trial = slot?.result;
		if (trial === undefined) continue;
		if (
			!reusable(trial) ||
			(slot.observerError !== undefined && typeof slot.observerError !== "string") ||
			(plan &&
				(trial.attempt !== (index % plan.attemptsPerTask) + 1 ||
					trial.taskId !== plan.tasks[Math.floor(index / plan.attemptsPerTask)]))
		)
			throw new Error("inconsistent lab checkpoint attempt");
		rememberDigest(digests, trial);
		slots.set(index, slot);
	}
	return { slots, digests };
}

function progress({ runId, startedAt, total }: Header, reusable: number): PendingRun {
	return { runId, startedAt, total, reusable };
}

function pending(
	runsDir: string,
	visit: (dir: string, header: Header) => void,
	onInvalid?: (id: string, message: string) => void,
): void {
	if (!existsSync(runsDir)) return;
	for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^run_[a-zA-Z0-9_-]+$/.test(entry.name)) continue;
		const root = join(runsDir, entry.name);
		const dir = join(root, "checkpoint");
		if (existsSync(join(root, "run.json")) || !existsSync(join(dir, "manifest.json"))) continue;
		try {
			visit(dir, headerAt(dir, entry.name));
		} catch (error) {
			if (existsSync(join(root, "run.json"))) continue;
			if (!onInvalid) throw error;
			onInvalid(entry.name, error instanceof Error ? error.message : String(error));
		}
	}
}

export function listPendingRuns(runsDir: string, onInvalid?: (id: string, message: string) => void): PendingRun[] {
	const runs: PendingRun[] = [];
	pending(runsDir, (dir, header) => runs.push(progress(header, readSlots(dir, header).slots.size)), onInvalid);
	return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function select(runsDir: string, resume: string | true, identity: CheckpointIdentity): string {
	if (typeof resume === "string") {
		if (!/^run_[a-zA-Z0-9_-]+$/.test(resume)) throw new Error("invalid lab run ID");
		return resume;
	}
	const matches: string[] = [];
	pending(runsDir, (_dir, header) => {
		if (isDeepStrictEqual(header.identity, identity)) matches.push(header.runId);
	});
	if (!matches.length) throw new Error("no compatible pending lab run for this suite, configuration and runner");
	if (matches.length > 1) throw new Error(`multiple compatible lab runs, select an ID: ${matches.join(", ")}`);
	return matches[0];
}

export function openCheckpoint(
	options: CheckpointOptions,
	identity: CheckpointIdentity,
	plan: Plan,
	fresh: { runId: string; startedAt: string },
) {
	const { runsDir, resume = false } = options;
	const runId = resume === false ? fresh.runId : select(runsDir, resume, identity);
	const root = join(runsDir, runId);
	const dir = join(root, "checkpoint");
	if (resume === false) {
		mkdirSync(runsDir, { recursive: true });
		mkdirSync(root, { mode: 0o700 });
		mkdirSync(dir);
	} else if (existsSync(join(root, "run.json")) || !existsSync(join(dir, "manifest.json"))) {
		throw new Error(`${runId} is not a pending lab run`);
	}
	// Keep the lease separate from the flushed trial files. A process killed
	// mid-run loses its SQLite writer lock without rolling back its verdicts.
	const lock = new DatabaseSync(join(dir, "writer.sqlite"));
	try {
		try {
			lock.exec("BEGIN IMMEDIATE");
		} catch (error) {
			if ((error as { errcode?: number }).errcode === 5) throw new Error(`lab run ${runId} is already active`);
			throw error;
		}
		if (existsSync(join(root, "run.json"))) throw new Error(`${runId} is already published`);
		const total = plan.tasks.length * plan.attemptsPerTask;
		if (resume === false) write(join(dir, "manifest.json"), runId, { version: 1, ...fresh, identity, total });
		const header = headerAt(dir, runId);
		if (header.total !== total || !isDeepStrictEqual(header.identity, identity))
			throw new Error(`${runId} has incompatible suite, configuration or runner`);
		const { slots, digests } = readSlots(dir, header, plan);
		return {
			root,
			reused: slots.size,
			progress: () => progress(header, slots.size),
			restore: (index: number) => slots.get(index),
			taskDigest: (taskId: string) => digests.get(taskId),
			save(index: number, result: AttemptResult, observerError?: string) {
				const slot: Slot = reusable(result) ? { result, observerError } : {};
				if (slot.result) rememberDigest(digests, slot.result);
				write(join(dir, `${index}.json`), [header, index], slot);
				if (slot.result) slots.set(index, slot);
			},
			close() {
				lock.close();
				if (existsSync(join(root, "run.json"))) rmSync(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		lock.close();
		throw error;
	}
}
