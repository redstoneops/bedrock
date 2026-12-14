import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import { afterEach, expect, it, vi } from "vitest";
import { type BackgroundTaskRow, BackgroundTasks, createTaskTool } from "../src/background.ts";
import { createBashTool } from "../src/bash.ts";
import { failure, type ToolContext, text } from "../src/types.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup(onFinish?: (row: BackgroundTaskRow) => void) {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-tasks-"));
	const audit = new MemoryAuditLog();
	const artifacts = new ArtifactStore({ kind: "memory" });
	const background = new BackgroundTasks(artifacts, onFinish);
	const ctx: ToolContext = {
		workspace,
		artifacts,
		background,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true, audit }),
	};
	cleanups.push(async () => {
		await background.close();
		rmSync(workspace, { recursive: true, force: true });
	});
	return { ctx, workspace, background, audit, artifacts, bash: createBashTool(ctx), task: createTaskTool(ctx) };
}

it("returns a handle before completion and exposes output without an early exit code", async () => {
	const { background, task } = setup();
	const end = Promise.withResolvers<void>();
	const started = background.start("subagent", "Inspect", async (signal, emit) => {
		emit("progress");
		signal.addEventListener("abort", () => end.resolve(), { once: true });
		await end.promise;
		return text("report");
	});
	expect(started.details).toMatchObject({ id: "task-1", status: "running", kind: "subagent", background: true });
	expect(started.details).not.toHaveProperty("exitCode");
	expect(background.output("task-1")).toContain("progress");
	const id = "task-1";
	const timeout = await task.execute("pending", { action: "wait", id, timeoutMs: 1 });
	expect(timeout.details).toMatchObject({ status: "running", timedOut: true });
	expect((await task.execute("status", { action: "status", id })).details).toMatchObject({ status: "running" });
	expect(JSON.stringify((await task.execute("list", { action: "list" })).content)).toContain("Inspect");
	end.resolve();
	const complete = await task.execute("done", { action: "wait", id });
	expect(complete.details).toMatchObject({ status: "completed" });
	expect(background.output(id)).toBe("report");
	expect(background.stop(id)).toBe(false);
});

it("runs the normal shell in the requested directory, preserving failures, audit and artifacts", async () => {
	const notified = vi.fn();
	const { workspace, bash, task, audit, artifacts } = setup(notified);
	mkdirSync(join(workspace, "src"));
	const launch = await bash.execute("run", {
		command: "pwd; printf 'hello\\n'; printf '%040000d\\n' 1; echo LAST >&2; exit 7",
		cwd: "src",
		background: true,
	});
	expect(launch.details).toMatchObject({ id: "task-1", status: "running", kind: "bash" });
	expect(launch.details).not.toHaveProperty("exitCode");
	const finish = await task.execute("wait", { action: "wait", id: "task-1" });
	expect(finish.isError).toBe(true);
	expect(finish.details).toMatchObject({ status: "failed", exitCode: 7 });
	expect(notified).toHaveBeenCalledTimes(1);
	expect(notified).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1", status: "failed", exitCode: 7 }));
	const output = await task.execute("read", { action: "output", id: "task-1" });
	expect(output.details).toMatchObject({ status: "failed", exitCode: 7 });
	expect(output.content).toEqual(finish.content);
	const id = (finish.details as { artifact: string }).artifact;
	const full = artifacts.getById(id);
	expect(full).toContain("/src");
	expect(full).toContain("hello");
	expect(full).toContain("LAST");
	expect(JSON.stringify(finish.content)).toContain(id);
	expect(audit.byTool("bash")).toHaveLength(1);
	expect(audit.byTool("bash")[0]).toMatchObject({ executed: true, exitCode: 7 });
});

it("checks policy and workspace before claiming a task, and refuses a host without a manager", async () => {
	const { workspace, background, bash, ctx } = setup();
	ctx.sandbox = new Sandbox({ workspace, preset: "strict", autonomous: false });
	expect((await bash.execute("deny", { command: "echo denied", background: true })).isError).toBe(true);
	expect((await bash.execute("outside", { command: "echo x", background: true, cwd: ".." })).isError).toBe(true);
	expect((await bash.execute("aborted", { command: "echo x", background: true }, AbortSignal.abort())).isError).toBe(
		true,
	);
	expect(background.list()).toEqual([]);
	const disabled = createBashTool({ ...ctx, background: undefined });
	expect((await disabled.execute("no-manager", { command: "echo x", background: true })).isError).toBe(true);
});

it.skipIf(process.platform === "win32")("stops the shell process group and waits for the audit entry", async () => {
	const { workspace, bash, background, task, audit } = setup();
	const marker = join(workspace, "child");
	await bash.execute("launch", { command: "sleep 30 & echo $! >child; echo READY; wait", background: true });
	await vi.waitFor(() => expect(background.output("task-1")).toContain("READY"));
	expect(existsSync(marker)).toBe(true);
	const pid = Number(readFileSync(marker, "utf8").trim());
	expect(pid).toBeGreaterThan(1);
	const result = await task.execute("stop", { action: "stop", id: "task-1" });
	expect(result.details).toMatchObject({ status: "cancelled", exitCode: 130 });
	expect(audit.byTool("bash")[0]).toMatchObject({ executed: true, exitCode: 130 });
	await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
});

it("interrupts one wait without cancelling the task and settles all jobs on close", async () => {
	const { background, task } = setup();
	const waiter = new AbortController();
	let stopped = 0;
	for (const kind of ["subagent", "bash"] as const)
		background.start(kind, kind, async (signal) => {
			await new Promise<void>((resolve) =>
				signal.addEventListener(
					"abort",
					() => {
						stopped++;
						resolve();
					},
					{ once: true },
				),
			);
			return text("finished after abort");
		});
	await Promise.resolve();
	const waiting = task.execute("wait", { action: "wait", id: "task-1" }, waiter.signal);
	waiter.abort();
	expect((await waiting).isError).toBe(true);
	expect(getEventListeners(waiter.signal, "abort")).toHaveLength(0);
	expect(background.list().every((row) => row.status === "running")).toBe(true);
	await background.close();
	expect(stopped).toBe(2);
	expect(background.list().map((row) => row.status)).toEqual(["cancelled", "cancelled"]);
	expect(background.start("bash", "closed", async () => text("no")).isError).toBe(true);
});

it("retains bounded redacted output, isolates failures, and rejects missing handles", async () => {
	const { background, task, artifacts } = setup();
	background.start("subagent", "TOKEN=losethis", async (_signal, emit) => {
		emit("TOKEN=los");
		emit("ethis\n");
		expect(background.output("task-1")).toBe("TOKEN=***\n");
		return text(`${"x".repeat(100000)}\nTOKEN=losethis`);
	});
	background.start("subagent", "error", async () => {
		throw new Error("TOKEN=losethis");
	});
	background.start("subagent", "refused", async () => failure("declined"));
	const result = await task.execute("wait", { action: "wait", id: "task-1" });
	expect(JSON.stringify(result)).not.toContain("losethis");
	expect(JSON.stringify(result).length).toBeLessThan(40000);
	const { artifact } = result.details as { artifact: string };
	expect(artifacts.getById(artifact)).toContain("TOKEN=***");
	expect((await task.execute("bad", { action: "wait", id: "task-2" })).isError).toBe(true);
	expect(background.output("task-2")).not.toContain("losethis");
	expect(background.list().map((row) => row.status)).toEqual(["completed", "failed", "failed"]);
	expect((await task.execute("bad", { action: "status" })).isError).toBe(true);
	expect((await task.execute("missing", { action: "stop", id: "task-404" })).isError).toBe(true);
});

it("reserves 64 slots synchronously, rejects overflow and bounds history without evicting active work", async () => {
	const notified = vi.fn();
	const { background } = setup(notified);
	const run = vi.fn(async (signal: AbortSignal) => {
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		return text("released");
	});
	for (let i = 0; i < 64; i++) background.start("subagent", "busy", run);
	expect(background.start("bash", "excess", run).isError).toBe(true);
	expect(run).toHaveBeenCalledTimes(64);
	background.cancelAll();
	await background.control({ action: "wait", id: "task-64" });
	expect(notified).toHaveBeenCalledTimes(64);
	expect(background.list().every((row) => row.status === "cancelled")).toBe(true);
	background.start("bash", "keep", run);
	for (let i = 0; i < 130; i++) {
		background.start("subagent", "short", async () => text("done"));
		await background.control({ action: "wait", id: `task-${66 + i}` });
	}
	expect(background.list()).toHaveLength(128);
	expect(background.output("task-1")).toBeUndefined();
	expect(background.list()[0]).toMatchObject({ id: "task-65", status: "running" });
	expect(background.list().at(-1)).toMatchObject({ id: "task-195", status: "completed" });
});

it("bounds single-line UTF-8 live and final output and stores the complete report", async () => {
	const { background, task, artifacts } = setup();
	const line = `${"界".repeat(40_000)}END`;
	background.start("subagent", "single", async (_signal, emit) => {
		emit(line);
		return text(line);
	});
	const live = background.output("task-1") ?? "";
	expect(Buffer.byteLength(live)).toBeLessThanOrEqual(16 * 1024);
	expect(live).toMatch(/END$/);
	expect(live).not.toContain("�");
	const result = await task.execute("done", { action: "wait", id: "task-1" });
	const final = background.output("task-1") ?? "";
	expect(Buffer.byteLength(final)).toBeLessThanOrEqual(36_000);
	expect(final).toMatch(/END$/);
	expect(final).not.toContain("�");
	const { artifact } = result.details as { artifact: string };
	expect(artifacts.getById(artifact)).toEqual(line);
});

it("links cancellation to the launch signal and prevents double cancellation or notification", async () => {
	const notified = vi.fn(() => {
		throw new Error("surface detached");
	});
	const { background, bash, task } = setup(notified);
	const parent = new AbortController();
	await bash.execute("run", { command: "sleep 30", background: true }, parent.signal);
	parent.abort();
	expect(background.stop("task-1")).toBe(false);
	const result = await task.execute("cancelled", { action: "wait", id: "task-1" });
	expect(result.details).toMatchObject({ status: "cancelled", exitCode: 130 });
	expect(notified).toHaveBeenCalledTimes(1);
	expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
});

it("asks at launch and never opens a network modal for a detached command", async () => {
	const { background, ctx, workspace, task, bash } = setup();
	ctx.sandbox = new Sandbox({ workspace, preset: "standard", autonomous: false, containerImage: "test-only" });
	const run = vi.spyOn(ctx.sandbox, "runAsync").mockResolvedValue({
		exitCode: 128,
		stdout: "",
		stderr: "Could not resolve host: example.invalid",
		durationMs: 1,
		sandboxDenied: false,
	});
	vi.spyOn(ctx.sandbox, "check").mockReturnValue({ effect: "ask", reason: "test approval", ruleId: "test" });
	const approval = Promise.withResolvers<boolean>();
	ctx.onPermission = vi.fn(() => approval.promise);
	ctx.requestNetwork = vi.fn(async () => true);
	const pending = bash.execute("launch", { command: "echo example", background: true });
	expect(background.list()).toEqual([]);
	expect(run).not.toHaveBeenCalled();
	approval.resolve(true);
	await pending;
	const result = await task.execute("done", { action: "wait", id: "task-1" });
	expect(result.details).toMatchObject({ status: "failed", exitCode: 128 });
	expect(ctx.onPermission).toHaveBeenCalledTimes(1);
	expect(ctx.requestNetwork).not.toHaveBeenCalled();
	expect(run).toHaveBeenCalledTimes(1);
	expect(ctx.sandbox.policy.network).toBe("none");
});

it("keeps the latest fragmented output legible across repeated compaction", async () => {
	const { background } = setup();
	background.start("subagent", "stream", async (_signal, emit) => {
		for (let i = 0; i < 65_536; i++) emit("0123456789abcdef");
		emit("\u001b[31mTOKEN=red");
		emit("actable\u001b[0m\nlast line");
		return text("complete");
	});
	const live = background.output("task-1") ?? "";
	expect(Buffer.byteLength(live)).toBeLessThanOrEqual(16 * 1024);
	expect(live).toMatch(/TOKEN=\*\*\*\nlast line$/);
	expect(live).not.toContain("redactable");
	expect(live).not.toContain("\u001b");
	await background.control({ action: "wait", id: "task-1" });
	expect(background.output("task-1")).toBe("complete");
});
