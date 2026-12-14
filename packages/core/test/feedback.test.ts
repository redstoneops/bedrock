import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { Ledger } from "@bedrock/ledger";
import { type BedrockEvent, type CheckFeedback, createId, defaultConfig, type Mission } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import { contentTag } from "@bedrock/tools";
import type { AfterToolCallContext } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createCheckFeedback } from "../src/feedback.ts";
import { QuickSession, runMission } from "../src/index.ts";

const command = "node check.cjs";
function call(name: string, args: object, details: object, isError = false): AfterToolCallContext {
	return {
		assistantMessage: fauxAssistantMessage(""),
		context: { messages: [] },
		toolCall: fauxToolCall(name, {}),
		args,
		result: { content: [{ type: "text", text: "private output" }], details, isError },
		isError,
	};
}

const check = (exitCode: number, script = command) => call("bash", { command: script }, { exitCode }, exitCode !== 0);
const edit = call("code", { reason: "private reason" }, { additions: 1, deletions: 1 });

describe("per-agent check feedback", () => {
	it("keeps Quick retries while steering and starts fresh on a new prompt", async ({ onTestFinished }) => {
		const workspace = mkdtempSync(join(tmpdir(), "bedrock-quick-feedback-"));
		onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
		writeFileSync(join(workspace, "check.cjs"), "process.exit(1);");
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const test = () => fauxAssistantMessage([fauxToolCall("bash", { command })]);
		faux.setResponses([
			test(),
			test(),
			fauxAssistantMessage("Still failing."),
			test(),
			fauxAssistantMessage("Failed."),
		]);
		const checks: CheckFeedback[] = [];
		const session = new QuickSession({
			ai: new Ai({ config: defaultConfig(), models }),
			workspace,
			sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: (event) => {
				if (event.type !== "check_feedback") return;
				checks.push(event.feedback);
				if (checks.length === 1) void session.send("Retry once");
			},
		});
		await session.send("Check the build");
		expect(checks.map((check) => check.attempt)).toEqual([1, 2]);
		await session.send("Start a new check");
		expect(checks.map((check) => check.attempt)).toEqual([1, 2, 1]);
	});

	it("counts a background check once on observed exit, never on launch or cancellation", async () => {
		const events: CheckFeedback[] = [];
		const hook = createCheckFeedback((e) => events.push(e));
		for (const status of ["cancelled", "completed"]) {
			const details = { background: true, id: status, status: "running" };
			await hook(call("bash", { command, background: true }, details));
			await hook(call("task", { action: "status" }, details));
			expect(events).toHaveLength(0);
			const done = call("task", { action: "wait" }, { ...details, status, exitCode: 0 });
			await hook(done);
			await hook(done);
		}
		expect(events).toEqual([{ command, status: "passed", attempt: 1, exitCode: 0 }]);
	});

	it("deduplicates guidance and only closes the failure on a successful rerun in the same directory", async () => {
		const events: CheckFeedback[] = [];
		const hook = createCheckFeedback((e) => events.push(e));
		const failure = await hook(check(1));
		expect(failure?.content?.at(-1)).toEqual({ type: "text", text: expect.stringContaining("Isolate") });
		expect(JSON.stringify(failure?.content?.at(-1))).not.toContain("private");
		expect(await hook(check(1))).toBeUndefined();
		expect(await hook(check(0, "node --test"))).toBeUndefined();
		for (const skipped of [
			call("bash", { command, cwd: "src" }, { exitCode: 0 }),
			call("bash", { command }, { exitCode: 0 }, true),
			call("bash", { command: "npm test && printf private" }, { exitCode: 1 }, true),
			call("bash", { command }, { exitCode: 1, sandboxDenied: true }, true),
			call("bash", { command }, {}, true),
			call("code", { dryRun: true }, { additions: 1 }),
			call("code", {}, { dryRun: true, additions: 1 }),
			call("edit", {}, { additions: 0, deletions: 0 }),
			call("write", {}, { additions: 1 }, true),
			call("finish", {}, {}),
		])
			expect(await hook(skipped)).toBeUndefined();
		expect(await hook(edit, AbortSignal.abort())).toBeUndefined();
		const reminder = await hook(edit);
		expect(reminder?.content?.at(-1)).toEqual({ type: "text", text: expect.stringContaining(`Rerun ${command}`) });
		expect(JSON.stringify(reminder?.content?.at(-1))).not.toContain("private");
		expect(await hook(edit)).toBeUndefined();
		expect(await hook(call("bash", { command, cwd: "." }, { exitCode: 0 }))).toBeUndefined();
		expect(await hook(edit)).toBeUndefined();
		expect(events).toEqual([
			{ command, status: "failed", attempt: 1, exitCode: 1 },
			{ command, status: "failed", attempt: 2, exitCode: 1 },
			{ command: "node --test", status: "passed", attempt: 1, exitCode: 0 },
			{ command, status: "recheck", attempt: 2 },
			{ command, status: "recovered", attempt: 3, exitCode: 0 },
		]);
	});

	it("keeps concurrent failures independent and combines their edit reminder", async () => {
		const events: CheckFeedback[] = [];
		const hook = createCheckFeedback((e) => events.push(e));
		await hook(check(1));
		await hook(check(2, "lake build"));
		const reminder = await hook(edit);
		expect(reminder?.content).toHaveLength(2);
		expect(JSON.stringify(reminder?.content?.at(-1))).toContain("node check.cjs, lake build");
		await hook(check(0));
		await hook(check(1, "lake build"));
		await hook(edit);
		expect(events.at(-1)).toEqual({ command: "lake build", attempt: 2, status: "recheck" });
	});

	it.for(["open", "quick", "gated", "unfinished"])(
		"handles real command results in %s mode without extra turns",
		async (mode, { onTestFinished }) => {
			const workspace = mkdtempSync(join(tmpdir(), "bedrock-feedback-"));
			const ledger = new Ledger({ path: ":memory:" });
			onTestFinished(() => {
				ledger.close();
				rmSync(workspace, { recursive: true, force: true });
			});
			const source = "module.exports = (a,b) => a - b;\n";
			writeFileSync(join(workspace, "sum.cjs"), source);
			writeFileSync(join(workspace, "check.cjs"), "process.exit(require('./sum.cjs')(2,1) === 3 ? 0 : 1);\n");
			const faux = fauxProvider();
			const models = createModels();
			models.setProvider(faux.provider);
			const results: string[] = [];
			const test = fauxAssistantMessage([fauxToolCall("bash", { command })]);
			const finish = fauxAssistantMessage([
				fauxToolCall("finish", { summary: "Reported.", checks: [], unverified: [] }),
			]);
			faux.setResponses([
				test,
				(context) => {
					results.push(JSON.stringify(context.messages.at(-1)));
					if (mode === "unfinished") return finish;
					return fauxAssistantMessage([
						fauxToolCall("code", {
							reason: "Fix addition",
							path: "sum.cjs",
							tag: contentTag(source),
							edits: [{ old: "a - b", new: "a + b" }],
						}),
					]);
				},
				(context) => {
					results.push(JSON.stringify(context.messages.at(-1)));
					return fauxAssistantMessage([fauxToolCall("bash", { command })]);
				},
				(context) => {
					results.push(JSON.stringify(context.messages.at(-1)));
					return mode === "quick" ? fauxAssistantMessage("Reported.") : finish;
				},
			]);
			const events: BedrockEvent[] = [];
			const options = {
				ai: new Ai({ config: defaultConfig(), models }),
				workspace,
				sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
				artifacts: new ArtifactStore({ kind: "memory" }),
				onEvent: (event: BedrockEvent) => events.push(event),
			};
			if (mode === "quick") {
				await new QuickSession(options).send("Repair the sum");
			} else {
				const mission: Mission = {
					id: createId("mission"),
					workspace,
					baseTree: "a",
					createdAt: "t",
					updatedAt: "t",
					status: "running",
					phase: "execute",
					spec: {
						goal: "Repair the sum",
						mode: "run",
						isolation: "worktree",
						budget: {},
						gateCommands: mode === "gated" ? [command] : [],
					},
				};
				const result = await runMission({ ...options, ledger, mission, maxAttempts: 1, minEffortTurns: 0 });
				expect(result.finalState).toBe(mode === "gated" ? "passed" : "unverified");
				if (mode === "unfinished") expect(result.proof.review?.commands).toEqual([{ command, exitCode: 1 }]);
			}
			const feedback = events.filter((e) => e.type === "check_feedback").map((e) => e.feedback.status);
			expect(feedback).toEqual(
				mode === "gated" ? [] : mode === "unfinished" ? ["failed"] : ["failed", "recheck", "recovered"],
			);
			expect(JSON.stringify(events.filter((e) => e.type === "tool_call"))).not.toContain("[Bedrock]");
			expect(faux.state.callCount).toBe(mode === "unfinished" ? 2 : 4);
			if (mode === "gated") expect(results.join("")).not.toContain("[Bedrock]");
			else {
				expect(results[0]).toContain("Isolate the first failure");
				if (mode !== "unfinished") {
					expect(results[1]).toContain("Rerun node check.cjs");
					expect(results[2]).not.toContain("[Bedrock]");
				}
			}
		},
	);
});
