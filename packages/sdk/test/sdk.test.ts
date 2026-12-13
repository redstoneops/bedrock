import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "@bedrock/sandbox";
import { createBedrock, createVerifier, providerModel, scripted } from "@bedrock/sdk";
import { afterEach, expect, it, vi } from "vitest";

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project() {
	const root = mkdtempSync(join(tmpdir(), "bedrock-sdk-"));
	roots.push(root);
	const workspace = join(root, "project");
	mkdirSync(workspace);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace });
	git("init", "-q");
	git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-qm", "base");
	return { workspace, worktreeRoot: join(root, "worktrees") };
}

function write(path: string) {
	return scripted([
		{ tools: [{ name: "write", args: { path, content: "42\n" } }] },
		{ tools: [{ name: "finish", args: { summary: "All checks passed", checks: [], unverified: [] } }] },
	]);
}
const task = { goal: "Write the answer", gate: ["test -f answer.txt"], maxAttempts: 1 };

it("loads a JS extension, emits copies of events, and applies the verified worktree", async () => {
	const options = project();
	writeFileSync(
		join(options.workspace, "extension.mjs"),
		`export default {
		name: "acceptance",
		checks: [{ name: "answer", command: "grep -qx 42 answer.txt", visibility: "holdout" }]
	}`,
	);
	const seen: string[] = [];
	const client = createBedrock({ ...options, createAi: write("answer.txt"), extensions: ["./extension.mjs"] });
	const handle = client.start({
		...task,
		onEvent(event) {
			seen.push(event.type);
			if (event.type === "mission_finish") event.proof.finalState = "failed";
		},
	});
	const result = await handle.result;
	expect(result.finalState, result.proof.summary).toBe("passed");
	expect(result.proof.finalState).toBe("passed");
	expect(result.proof.missionId).toBe(handle.id);
	expect(result.proof.delivery?.commit).toBeUndefined();
	expect(result.proof.delivery?.prUrl).toBeUndefined();
	expect(result.proof.gate?.holdout).toHaveLength(1);
	expect(result.proofPath && existsSync(result.proofPath)).toBe(true);
	expect(seen.at(0)).toBe("mission_start");
	expect(seen.at(-1)).toBe("mission_finish");
	expect(readFileSync(join(options.workspace, "answer.txt"), "utf8")).toBe("42\n");
});

it("rejects a false completion, then restores the partial candidate across clients", async () => {
	const options = {
		...project(),
		extensions: [
			{
				name: "coverage",
				checks: [{ name: "extra", command: "test -f extra.txt", visibility: "holdout" as const }],
			},
		],
	};
	const first = createBedrock({ ...options, createAi: write("answer.txt") });
	const failed = await first.run(task);
	expect(failed.finalState).not.toBe("passed");
	expect(failed.proof.gate?.holdout[0]?.status).toBe("failed");
	expect(existsSync(join(options.workspace, "answer.txt"))).toBe(false);
	const next = createBedrock({ ...options, createAi: write("extra.txt") });
	await expect(next.resume({ ...task, goal: "Wrong goal" })).rejects.toThrow("matching checkpoint");
	await expect(next.resume(task)).rejects.toThrow("Increase maxAttempts");
	const notices: string[] = [];
	const resumed = await next.resume({
		...task,
		maxAttempts: 2,
		onEvent(event) {
			if (event.type === "notice") notices.push(event.text);
		},
	});
	expect(notices.some((text) => text.includes("resumed from checkpoint"))).toBe(true);
	expect(resumed.finalState, resumed.proof.summary).toBe("passed");
	for (const file of ["answer.txt", "extra.txt"]) expect(existsSync(join(options.workspace, file))).toBe(true);
});

it("accepts steering and cancellation and releases the client for the next mission", async () => {
	const client = createBedrock({ ...project(), createAi: write("answer.txt") });
	const handle = client.start(task);
	expect(() => client.start(task)).toThrow("already running");
	handle.steer("Stop before making other changes");
	handle.cancel();
	expect((await handle.result).finalState).toBe("cancelled");
	const aborted = await client.run({ ...task, signal: AbortSignal.abort() });
	expect(aborted.finalState).toBe("cancelled");
	expect((await client.run(task)).finalState).toBe("passed");
});

it("pins the gate and verifies arbitrary harness output on each call", async () => {
	const { workspace } = project();
	const options = { workspace, gate: [...task.gate], holdout: ["grep -qx 42 answer.txt"] };
	const verifier = createVerifier(options);
	verifier.gate.checks.length = 0;
	options.holdout[0] = "true";
	expect((await verifier.verify()).finalState).toBe("failed");
	writeFileSync(join(workspace, "answer.txt"), "41\n");
	expect((await verifier.verify()).finalState).toBe("partial");
	writeFileSync(join(workspace, "answer.txt"), "42\n");
	expect((await verifier.verify()).finalState).toBe("passed");
	expect((await verifier.verify(AbortSignal.abort())).finalState).toBe("cancelled");
});

it("keeps missing evidence unverified and rejects unavailable providers before starting", async () => {
	const options = project();
	expect((await createVerifier(options).verify()).finalState).toBe("unverified");
	const client = createBedrock({ ...options, model: "nonexistent/model" });
	await expect(client.run(task)).rejects.toThrow("Unknown provider");
});

it("detects a rewritten project test before running its replacement", async () => {
	const { workspace } = project();
	writeFileSync(join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node check.js" } }));
	writeFileSync(join(workspace, "check.js"), "process.exit(1)");
	const verifier = createVerifier({ workspace });
	writeFileSync(join(workspace, "check.js"), "process.exit(0)");
	const verdict = await verifier.verify();
	expect(verdict.finalState).toBe("unverified");
	expect(verdict.result.integrity.clean).toBe(false);
	expect(verdict.result.visible).toContainEqual(expect.objectContaining({ name: "test", status: "not_run" }));
});

it("resolves only the requested local catalog and refuses a missing model", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockImplementation(async () => Response.json({ data: [{ id: "team/example:7b" }] }));
	vi.stubGlobal("fetch", request);
	const signal = new AbortController().signal;
	const ai = await providerModel("ollama/team/example:7b")(signal);
	expect(ai.resolve("worker").model.id).toBe("team/example:7b");
	expect(ai.resolve("advisor").model.provider).toBe("ollama");
	await expect(providerModel("ollama/missing")(signal)).rejects.toThrow("Model unavailable");
	expect(request.mock.calls.map(([url]) => String(url))).toEqual(Array(2).fill("http://127.0.0.1:11434/v1/models"));
});

it.each([undefined, "standard"] as const)("handles a scripted shell write with permissions %s", async (permissions) => {
	const options = project();
	const command = "printf 42 > local.txt";
	const runShell = vi.spyOn(Sandbox.prototype, "runAsync");
	// A nested OS sandbox can be unavailable in CI. Inspect its policy without launching it.
	if (permissions)
		runShell.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", durationMs: 0, sandboxDenied: false });
	const client = createBedrock({
		...options,
		permissions,
		createAi: scripted([
			{ tools: [{ name: "bash", args: { command } }] },
			{ tools: [{ name: "write", args: { path: "answer.txt", content: "42\n" } }] },
			{ tools: [{ name: "finish", args: { summary: "Done", checks: [], unverified: [] } }] },
		]),
	});
	const result = await client.run(task);
	expect(result.finalState, result.proof.summary).toBe("passed");
	expect(runShell).toHaveBeenCalledWith(command, expect.anything());
	const worker = runShell.mock.contexts[0];
	if (permissions === "standard") {
		expect(worker).toMatchObject({ config: { preset: "standard" }, policy: { network: "none" } });
	} else {
		expect(worker).toMatchObject({ config: { preset: "yolo" }, policy: { network: "all" }, backend: "none" });
		expect(readFileSync(join(options.workspace, "local.txt"), "utf8")).toBe("42");
	}
});

it("validates delivery and commits a verified patch only on explicit request", async () => {
	const options = project();
	const git = (...args: string[]) => execFileSync("git", args, { cwd: options.workspace, encoding: "utf8" }).trim();
	git("config", "user.name", "Test");
	git("config", "user.email", "test@localhost");
	const client = createBedrock({ ...options, createAi: write("answer.txt") });
	// @ts-expect-error A JavaScript caller can pass malformed input.
	expect(() => client.start({ ...task, delivery: "unknown" })).toThrow("Expected delivery");
	const before = git("rev-parse", "HEAD");
	const result = await client.run({ ...task, delivery: "commit" });
	expect(result.finalState, result.proof.summary).toBe("passed");
	expect(git("rev-parse", "HEAD")).not.toBe(before);
	expect(result.proof.delivery?.commit).toBe(git("rev-parse", "HEAD"));
	expect(result.proof.delivery?.prUrl).toBeUndefined();
	expect(git("show", "HEAD:answer.txt")).toBe("42");
});
