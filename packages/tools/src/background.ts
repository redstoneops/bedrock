// Per-session ownership keeps task IDs local. Live previews and retained history
// are bounded independently, as in oh-my-pi async/job-output.ts (MIT) and the
// Codex unified_exec process manager (Apache-2.0).
import { stripVTControlCharacters } from "node:util";
import { type ArtifactStore, truncateOutput } from "@bedrock/context";
import { redact } from "@bedrock/sandbox";
import type { AgentTool, AgentToolParams } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { failure, type ToolContext, text, textPrefix } from "./types.ts";

const MAX_RUNNING = 64;
const HISTORY = 128;
const LIVE_BYTES = 16 * 1024;
const MAX_WAIT = 600_000;

export interface BackgroundTaskRow {
	id: string;
	kind: "bash" | "subagent";
	label: string;
	status: "running" | "completed" | "failed" | "cancelled";
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
	durationMs?: number;
	artifact?: string;
	truncated?: boolean;
	sandboxDenied?: boolean;
}

type Result = ReturnType<typeof text>;
type Runner = (signal: AbortSignal, output: (chunk: string) => void) => Promise<Result>;
interface Job {
	row: BackgroundTaskRow;
	controller: AbortController;
	log: string;
	waiters: Set<() => void>;
}

const taskParameters = obj({
	action: oneOf(["list", "status", "output", "wait", "stop"], {
		description: "List tasks, inspect one, read output, wait for completion or request cancellation.",
	}),
	id: opt(str({ description: "Task ID from a launch or task list. Required except for list." })),
	timeoutMs: opt(
		int({
			description: "How long to wait, in milliseconds. Default 30000. Expiry does not cancel the task.",
			minimum: 0,
			maximum: MAX_WAIT,
		}),
	),
});

function clean(value: string): string {
	const plain = stripVTControlCharacters(value)
		.replace(/\r\n?/g, "\n")
		.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
	return redact(plain).text;
}

function isDetails(value: JsonValue | undefined): value is Record<string, JsonValue> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function summary(row: BackgroundTaskRow): string {
	const exit = row.exitCode === undefined ? "" : ` · exit ${row.exitCode}`;
	return `${row.id} · ${row.kind} · ${row.status}${exit} · ${row.label}`;
}

/** Interrupting a waiter never terminates the process it is observing. */
function waitFor(job: Job, timeout: number, signal?: AbortSignal): Promise<"done" | "timeout" | "interrupted"> {
	if (signal?.aborted) return Promise.resolve("interrupted");
	if (job.row.status !== "running") return Promise.resolve("done");
	if (!timeout) return Promise.resolve("timeout");
	return new Promise((resolve) => {
		const finish = (state: "done" | "timeout" | "interrupted") => {
			clearTimeout(timer);
			job.waiters.delete(done);
			signal?.removeEventListener("abort", abort);
			resolve(state);
		};
		const done = () => finish("done");
		const abort = () => finish("interrupted");
		const timer = setTimeout(() => finish("timeout"), timeout);
		job.waiters.add(done);
		signal?.addEventListener("abort", abort, { once: true });
	});
}

export class BackgroundTasks {
	#jobs = new Map<string, Job>();
	#serial = 0;
	#closed = false;
	#artifacts?: ArtifactStore;
	#onFinish?: (row: BackgroundTaskRow) => void;

	constructor(artifacts?: ArtifactStore, onFinish?: (row: BackgroundTaskRow) => void) {
		this.#artifacts = artifacts;
		this.#onFinish = onFinish;
	}

	start(kind: BackgroundTaskRow["kind"], label: string, run: Runner, parent?: AbortSignal): Result {
		if (parent?.aborted) return failure("background launch cancelled");
		if (this.#closed) return failure("background task manager closed");
		const values = [...this.#jobs.values()];
		if (values.filter((job) => job.row.status === "running").length >= MAX_RUNNING)
			return failure(`${MAX_RUNNING} tasks already running. Wait for one or stop it.`);
		if (values.length >= HISTORY) {
			const oldest = values.find((job) => job.row.status !== "running");
			if (oldest) this.#jobs.delete(oldest.row.id);
		}
		const id = `task-${++this.#serial}`;
		const row: BackgroundTaskRow = {
			id,
			kind,
			label: textPrefix(clean(label).replace(/\s+/g, " ").trim(), 120) || kind,
			status: "running",
			startedAt: Date.now(),
		};
		const job: Job = { row, controller: new AbortController(), log: "", waiters: new Set() };
		this.#jobs.set(id, job);
		if (parent) {
			const cancel = () => job.controller.abort();
			parent.addEventListener("abort", cancel, { once: true });
			job.waiters.add(() => parent.removeEventListener("abort", cancel));
		}
		const launch = text(
			`Started ${id} (${kind}). This is not a completion. Use task with action "wait" and id "${id}" for the result.`,
			{ ...row, background: true },
		);
		// A delegated worker reserves its slot synchronously before the next launch.
		void this.#run(job, run);
		return launch;
	}

	list(): BackgroundTaskRow[] {
		return Array.from(this.#jobs.values(), (job) => ({ ...job.row }));
	}

	output(id: string): string | undefined {
		const job = this.#jobs.get(id);
		return job ? clean(job.log) : undefined;
	}

	stop(id: string): boolean {
		const job = this.#jobs.get(id);
		if (!job || job.row.status !== "running" || job.controller.signal.aborted) return false;
		job.controller.abort();
		return true;
	}

	cancelAll(): void {
		for (const id of this.#jobs.keys()) this.stop(id);
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.cancelAll();
		await Promise.all(
			[...this.#jobs.values()]
				.filter((job) => job.row.status === "running")
				.map((job) => new Promise<void>((resolve) => job.waiters.add(resolve))),
		);
	}

	async #run(job: Job, run: Runner): Promise<void> {
		const { controller, row } = job;
		try {
			if (controller.signal.aborted) return;
			let bytes = 0;
			const result = await run(controller.signal, (chunk) => {
				if (controller.signal.aborted || row.status !== "running") return;
				job.log += chunk;
				bytes += Buffer.byteLength(chunk);
				if (bytes <= LIVE_BYTES) return;
				// Redact the combined stream before cutting it. Leave room for 4 KiB
				// of small writes so each update needn't rescan the entire preview.
				const tail = truncateOutput(clean(job.log), {
					maxBytes: LIVE_BYTES - 4096,
					headLines: 0,
					tailLines: 200,
				});
				job.log = tail.truncated ? tail.tail : tail.text;
				bytes = Buffer.byteLength(job.log);
				row.truncated = true;
			});
			const details = isDetails(result.details) ? result.details : {};
			if (typeof details.exitCode === "number") row.exitCode = details.exitCode;
			if (typeof details.durationMs === "number") row.durationMs = details.durationMs;
			if (typeof details.sandboxDenied === "boolean") row.sandboxDenied = details.sandboxDenied;
			if (typeof details.artifact === "string" && /^art_[0-9a-f]{32}$/.test(details.artifact))
				row.artifact = details.artifact;
			const final = clean(result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"));
			if (final) {
				const compact = truncateOutput(final, { maxBytes: 36_000, maxLines: 420 });
				job.log = compact.text;
				row.truncated = compact.truncated || details.truncated === true;
				if (compact.truncated && !row.artifact) row.artifact = this.#artifacts?.put(final).id;
			}
			row.status = result.isError || (row.exitCode !== undefined && row.exitCode !== 0) ? "failed" : "completed";
		} catch (error) {
			job.log = textPrefix(clean(error instanceof Error ? error.message : "background task failed"), 2000);
			row.status = "failed";
		} finally {
			if (controller.signal.aborted) row.status = "cancelled";
			row.finishedAt = Date.now();
			row.durationMs ??= Math.max(0, row.finishedAt - row.startedAt);
			for (const wake of job.waiters) wake();
			job.waiters.clear();
			// A surface may have disappeared during shutdown. Never lose the settled result.
			try {
				this.#onFinish?.({ ...row });
			} catch {}
		}
	}

	async control(params: AgentToolParams<typeof taskParameters>, signal?: AbortSignal): Promise<Result> {
		if (signal?.aborted) return failure("task control interrupted");
		const { action, id, timeoutMs = 30_000 } = params;
		if (action === "list") {
			const tasks = this.list();
			return text(tasks.map(summary).join("\n") || "No background tasks.", { tasks });
		}
		if (!id) return failure("provide the id from task list");
		const job = this.#jobs.get(id);
		if (!job) return failure("unknown task ID. Use task list for current session IDs.");
		if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT)
			return failure(`timeoutMs must be an integer from 0 to ${MAX_WAIT}`);
		const stopped = action === "stop" && this.stop(id);
		const state = action === "wait" || action === "stop" ? await waitFor(job, timeoutMs, signal) : undefined;
		if (state === "interrupted") return failure("task control interrupted", { id, status: job.row.status });
		const { row } = job;
		const details = {
			...row,
			background: true,
			...(state === "timeout" ? { timedOut: true } : {}),
			...(action === "stop" ? { stopped } : {}),
		};
		const lines = [summary(row)];
		if (state === "timeout") lines.push("Wait expired. Check again with task status.");
		if (action === "output" || action === "wait") {
			const output = clean(job.log);
			if (row.status === "running" && row.truncated) lines.push("[recent output only]");
			if (output) lines.push(output);
			if (row.artifact && !output.includes(row.artifact)) lines.push(`full output: artifact ${row.artifact}`);
		}
		const failed = action === "wait" && (row.status === "failed" || row.status === "cancelled");
		return (failed ? failure : text)(lines.join("\n"), details);
	}
}

export function createTaskTool(ctx: ToolContext): AgentTool<typeof taskParameters, JsonValue | undefined> {
	return {
		name: "task",
		label: "Background task",
		description:
			"List, inspect or stop this session's background jobs. Use wait with the task ID to see the final output and exit code. A timeout leaves the task running. A launch alone is not evidence of success.",
		parameters: taskParameters,
		execute: async (_id, params, signal) =>
			ctx.background?.control(params, signal) ?? failure("background tasks are unavailable in this context"),
	};
}
