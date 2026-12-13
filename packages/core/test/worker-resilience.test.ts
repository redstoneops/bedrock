import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { compileGate } from "@bedrock/gate";
import { Ledger } from "@bedrock/ledger";
import { createId, defaultConfig, type Mission } from "@bedrock/protocol";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import type { LedgerSink } from "@bedrock/tools";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { runWorker, type WorkerEvent } from "../src/index.ts";

const dirs: string[] = [];
function repo(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-worker-"));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), content, "utf8");
	}
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mission(root: string): Mission {
	return {
		id: createId("mission"),
		spec: { goal: "fix it", mode: "run", budget: {}, isolation: "worktree" },
		status: "running",
		phase: "execute",
		createdAt: "t",
		updatedAt: "t",
		workspace: root,
		baseTree: "a",
	};
}

describe("worker self-healing and overflow recovery", () => {
	it("steers a looping worker with StuckDetector before allowing it to finish", async () => {
		const root = repo({ "a.txt": "hello\n" });
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const promptsSeen: string[] = [];
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })]),
			fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })]),
			fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })]),
			(context: { messages: readonly unknown[] }) => {
				promptsSeen.push(JSON.stringify(context.messages.at(-1)));
				return fauxAssistantMessage([fauxToolCall("finish", { summary: "recovered", checks: [], unverified: [] })]);
			},
		]);
		const ai = new Ai({ config: defaultConfig(), models });
		const events: WorkerEvent[] = [];
		const outcome = await runWorker({
			spec: {
				missionId: createId("mission"),
				strategyId: createId("strategy"),
				role: "worker",
				brief: "fix it",
				workspace: root,
				baseCommit: "HEAD",
				turnCap: 20,
				kernel: false,
			},
			workerId: createId("worker"),
			mission: mission(root),
			gate: compileGate(mission(root)),
			ai,
			workspace: root,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink,
			onEvent: (event) => events.push(event),
		});

		expect(promptsSeen[0]).toContain("exact_repeat");
		expect(events.some((e) => e.type === "advisor" && e.text.includes("self-healing"))).toBe(true);
		expect(outcome.report.summary).toBe("recovered");
	});

	it("recovers from context-length overflow by compacting transcript and continuing", async () => {
		const root = repo({ "a.txt": "hello\n" });
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })]),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" })]),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "400 context_length_exceeded: maximum context length reached (private diagnostic)",
			}),
			(context) => {
				expect(JSON.stringify(context.messages.at(-1))).toContain("compacted");
				return fauxAssistantMessage([
					fauxToolCall("finish", { summary: "survived context overflow", checks: [], unverified: [] }),
				]);
			},
		]);
		const ai = new Ai({ config: defaultConfig(), models });
		const events: WorkerEvent[] = [];
		const outcome = await runWorker({
			spec: {
				missionId: createId("mission"),
				strategyId: createId("strategy"),
				role: "worker",
				brief: "fix it",
				workspace: root,
				baseCommit: "HEAD",
				turnCap: 20,
				kernel: false,
			},
			workerId: createId("worker"),
			mission: mission(root),
			gate: compileGate(mission(root)),
			ai,
			workspace: root,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink,
			contextBudgetTokens: 4000,
			onEvent: (event) => events.push(event),
		});

		expect(events).toContainEqual({ type: "activity", activity: "retrying" });
		expect(events.some((e) => e.type === "stopped" || e.type === "error")).toBe(false);
		expect(JSON.stringify(events)).not.toContain("private diagnostic");
		expect(outcome.report.summary).toBe("survived context overflow");
		expect(outcome.error).toBeUndefined();
	});
});
