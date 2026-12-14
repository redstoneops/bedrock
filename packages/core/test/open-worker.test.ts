import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { compileGate } from "@bedrock/gate";
import { Ledger } from "@bedrock/ledger";
import { type BedrockEvent, createId, defaultConfig, type Mission } from "@bedrock/protocol";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import {
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	AutoImprove,
	forwardWorkerEvent,
	MissionController,
	planApproaches,
	type RunWorkerOptions,
	runWorker,
	type WorkerEvent,
	workerBrief,
} from "../src/index.ts";

async function run(steps: FauxResponseStep[], extra: Partial<RunWorkerOptions> = {}, required = false, turnCap = 8) {
	const root = mkdtempSync(join(tmpdir(), "bedrock-open-"));
	const ledger = new Ledger({ path: ":memory:" });
	try {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses(steps);
		const ai = new Ai({ config: defaultConfig(), models });
		const mission: Mission = {
			id: createId("mission"),
			spec: {
				goal: "Explore the recurrence and explain any partial results.",
				mode: "run",
				isolation: "worktree",
				budget: {},
			},
			workspace: root,
			status: "running",
			phase: "execute",
			createdAt: "t",
			updatedAt: "t",
			baseTree: "a",
		};
		const gate = compileGate(mission, undefined, { userCommands: required ? ["npm test"] : [] });
		const openTask = extra.openTask ?? true;
		const plan = await planApproaches({
			mission,
			gate,
			openTask,
			count: 1,
			round: 1,
			ai: required || !openTask ? undefined : ai,
		});
		const brief = workerBrief({ mission, gate, openTask, ...plan.approaches[0] });
		return await runWorker({
			spec: {
				missionId: mission.id,
				strategyId: createId("strategy"),
				role: "worker",
				brief,
				workspace: root,
				baseCommit: "",
				turnCap,
				kernel: false,
			},
			mission,
			gate,
			ai,
			openTask,
			workerId: createId("worker"),
			workspace: root,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", audit: new MemoryAuditLog(), autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger,
			...extra,
		});
	} finally {
		ledger.close();
		rmSync(root, { recursive: true, force: true });
	}
}

const finish = fauxAssistantMessage([
	fauxToolCall("finish", { summary: "Prepared an outline", checks: [], unverified: ["formal proof"] }),
]);

describe("open task worker", () => {
	it("uses the first response for the task and keeps the complete text as an unverified report", async () => {
		let prompt = "";
		const text = `A recorrência dobra a cada etapa.\n\n${"x".repeat(12000)}\nConclusão.`;
		const result = await run([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage(text);
			},
		]);
		expect(result.report.summary).toBe(text);
		expect(result.reportSource).toBe("text");
		expect(result.report.unverified).toEqual([]);
		expect(result.turns).toBe(1);
		expect(prompt).toContain("Explore the recurrence");
		expect(prompt).toContain("deliverables");
		expect(prompt).not.toMatch(/direct fix|gate already passes|until the gate passes|hidden holdout checks/i);
	});
	it("publishes activity once per block and keeps private reasoning out of worker events", async () => {
		const events: WorkerEvent[] = [];
		const response = fauxAssistantMessage([fauxThinking("hidden details".repeat(50)), fauxText("Result")]);
		const result = await run([response], { onEvent: (event) => events.push(event) });
		expect(events.filter((e) => e.type === "activity")).toEqual([
			{ type: "activity", activity: "waiting" },
			{ type: "activity", activity: "thinking" },
			{ type: "activity", activity: "responding" },
		]);
		expect(events.some((e) => e.type === "text" && e.start)).toBe(true);
		expect(JSON.stringify(events)).not.toContain("hidden");
		expect(result.report.summary).toBe("Result");
	});
	it.each(["finish", "text"])("requires the worker to settle running tasks before accepting %s", async (mode) => {
		const controller = new MissionController();
		const logs: string[] = [];
		const result = await run(
			[
				fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30", background: true })]),
				mode === "finish" ? finish : fauxAssistantMessage("Done"),
				(context) => {
					logs.push(JSON.stringify(context.messages));
					return fauxAssistantMessage([fauxToolCall("task", { action: "stop", id: "task-1" })]);
				},
				finish,
			],
			{ controller },
		);
		expect(logs[0]).toContain("Still running: task-1");
		expect(result.reportSource).toBe("finish");
		expect(controller.jobs).toHaveLength(0);
	});

	it.each(["finish", "text"])("performs a tool-free review between two %s deliveries", async (mode) => {
		const loop = new AutoImprove("Improve the outline", 2);
		const requests: string[] = [];
		const result = await run(
			[
				mode === "finish" ? finish : fauxAssistantMessage("Prepared an outline"),
				(ctx) => {
					requests.push(JSON.stringify(ctx.messages));
					expect(getCurrentTools(ctx.messages)).toHaveLength(0);
					return fauxAssistantMessage("Cover the missing case");
				},
				(ctx) => {
					requests.push(JSON.stringify(ctx.messages));
					return fauxAssistantMessage([
						fauxToolCall("finish", { summary: "Finished the revision", checks: [], unverified: [] }),
					]);
				},
			],
			{ autoImprove: loop },
		);
		expect(loop.completed).toBe(2);
		expect(requests[0]).toContain("Prepared an outline");
		expect(requests[1]).toContain("Cover the missing case");
		expect(result.report.summary).toBe("Finished the revision");
		expect(result.reportSource).toBe("finish");
	});

	it("accepts a finish report and preserves the limitations", async () => {
		const result = await run([finish]);
		expect(result.reportSource).toBe("finish");
		expect(result.report.unverified).toEqual(["formal proof"]);
		expect(result.turns).toBe(1);
	});
	it("does not swallow queued steering when the first answer is text", async () => {
		const controller = new MissionController();
		const result = await run(
			[
				() => {
					controller.steer("State the boundary case.");
					return fauxAssistantMessage("First reply.");
				},
				fauxAssistantMessage("The boundary case is n=0."),
			],
			{ controller },
		);
		expect(result.report.summary).toBe("The boundary case is n=0.");
		expect(result.turns).toBe(2);
	});
	it.each([
		fauxAssistantMessage("partial", { stopReason: "length" }),
		fauxAssistantMessage("failed", { stopReason: "error", errorMessage: "invalid API key" }),
		fauxAssistantMessage("interrupted", { stopReason: "aborted" }),
		fauxAssistantMessage("Sorry, I can't help with that."),
		fauxAssistantMessage("Não posso ajudar com esse pedido."),
	])("does not present an interrupted, truncated or refused response as an answer", async (message) => {
		const result = await run([message]);
		expect(result.reportSource).toBeUndefined();
		expect(Boolean(result.aborted || result.error || result.stoppedReason)).toBe(true);
	});
	it("counts a truncated attempt at the turn cap as incomplete", async () => {
		const result = await run([fauxAssistantMessage(" ")], {}, false, 1);
		expect(result.turnCapReached).toBe(true);
		expect(result.reportSource).toBeUndefined();
	});

	it("respects a budget stop before reporting text", async () => {
		const result = await run([fauxAssistantMessage("Draft")], { shouldStop: () => "budget exhausted" });
		expect(result.stoppedReason).toBe("budget exhausted");
		expect(result.reportSource).toBeUndefined();
	});

	it("reports the actual response after recovering from a failed tool", async () => {
		const result = await run([
			fauxAssistantMessage([fauxToolCall("read", { path: "absent.md" })]),
			fauxAssistantMessage([fauxToolCall("write", { path: "notes.md", content: "Partial result" })]),
			fauxAssistantMessage("Partial result saved in notes.md. The input file was absent."),
		]);
		expect(result.reportSource).toBe("text");
		expect(result.stats.failedToolCalls).toBe(1);
		expect(result.report.summary).toContain("Partial result saved");
	});

	it("retains the existing finish requirement when open tasks are disabled", async () => {
		const result = await run([fauxAssistantMessage("Done!"), finish], { openTask: false });
		expect(result.turns).toBe(2);
		expect(result.reportSource).toBeUndefined();
		expect(result.report.summary).toBe("Prepared an outline");
	});

	it("never treats plain text as an answer when the gate has checks", async () => {
		const result = await run([fauxAssistantMessage("Tests passed!"), finish], {}, true);
		expect(result.turns).toBe(2);
		expect(result.report.summary).toBe("Prepared an outline");
	});
});

it.each(["Interrupted fragment", ""])(
	"marks only visible partial output across a recovered model error (%s)",
	async (fragment) => {
		const events: BedrockEvent[] = [];
		const mission = createId("mission"),
			worker = createId("worker");
		const args = new Map();
		const result = await run(
			[
				fauxAssistantMessage(fragment, { stopReason: "error", errorMessage: "maximum context length" }),
				fauxAssistantMessage("Complete answer"),
			],
			{ onEvent: (event) => forwardWorkerEvent(event, worker, args, (e) => events.push(e), mission) },
		);
		expect(result.report.summary).toBe("Complete answer");
		const visible = events.flatMap((event) =>
			event.type === "notice" ? [event.text] : event.type === "assistant_delta" && event.text ? [event.text] : [],
		);
		const notices = visible.filter((item) => item.includes("Response interrupted"));
		expect(notices).toHaveLength(fragment ? 1 : 0);
		if (fragment) expect(visible.join("")).toMatch(/Interrupted fragmentResponse interrupted.*Complete answer/);
		expect(events.some((event) => event.type === "worker_activity" && event.activity === "retrying")).toBe(true);
	},
);

it("stops on the fifth consecutive thinking-only reply and emits one public advisor blocker", async () => {
	const events: WorkerEvent[] = [];
	const result = await run(
		[
			...Array.from({ length: 5 }, () => fauxAssistantMessage([fauxThinking("private reasoning"), fauxText(" ")])),
			fauxAssistantMessage("sixth"),
		],
		{ onEvent: (e) => events.push(e) },
	);
	expect(result.turns).toBe(5);
	expect(result.reportSource).toBeUndefined();
	expect(result.stoppedReason).toContain("5 consecutive");
	expect(events.filter((e) => e.type === "advisor" && e.tag === "blocker")).toHaveLength(1);
	expect(JSON.stringify(events)).not.toContain("private reasoning");
});

it("resets the thinking streak after a tool and counts responses instead of blocks", async () => {
	const thoughts = () =>
		Array.from({ length: 4 }, () => fauxAssistantMessage([fauxThinking("one"), fauxThinking("two")]));
	const result = await run(
		[
			...thoughts(),
			fauxAssistantMessage([fauxThinking("thought"), fauxToolCall("ls", { path: "." })]),
			...thoughts(),
			fauxAssistantMessage("Complete."),
		],
		{},
		false,
		12,
	);
	expect(result.turns).toBe(10);
	expect(result.reportSource).toBe("text");
	expect(result.report.summary).toBe("Complete.");
});

it("declares and runs a named JavaScript tool within the same worker prompt", async () => {
	const seen: string[][] = [];
	let result = "";
	const outcome = await run([
		(context) => {
			seen.push(getCurrentTools(context.messages).map((tool) => tool.name));
			return fauxAssistantMessage([
				fauxToolCall("create_extension", {
					name: "count_bad",
					description: "Count input rows that failed",
					code: "return input.rows.filter(row=>row.failed).length",
					instructions: "Avoid counting skipped rows.",
				}),
			]);
		},
		(context) => {
			seen.push(getCurrentTools(context.messages).map((tool) => tool.name));
			result = JSON.stringify(context.messages.filter((m) => m.role === "user"));
			return fauxAssistantMessage([
				fauxToolCall("count_bad", { input: { rows: [{ failed: true }, { failed: false }, { failed: true }] } }),
			]);
		},
		(context) => {
			result += JSON.stringify(context.messages.at(-1));
			return fauxAssistantMessage("Report ready.");
		},
	]);
	expect(seen[0]).not.toContain("count_bad");
	expect(seen[1]).toContain("count_bad");
	expect(seen[1]).toContain("finish");
	expect(result).toContain("Avoid counting skipped rows.");
	expect(result).toContain('"text":"2"');
	expect(outcome.stats.failedToolCalls).toBe(0);
});
