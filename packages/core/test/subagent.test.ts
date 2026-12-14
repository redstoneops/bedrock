import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { type BedrockEvent, defaultConfig } from "@bedrock/protocol";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import {
	createSubagentTool,
	MissionController,
	QuickSession,
	type SubagentLifecycle,
	SubagentPool,
} from "../src/index.ts";

const workspaces: string[] = [];
afterEach(() => {
	for (const path of workspaces.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-delegate-"));
	workspaces.push(workspace);
	const context = {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
	const config = defaultConfig();
	const faux = fauxProvider({ models: [{ id: "requested" }, { id: "alternative" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	config.roles.default = `${faux.provider.id}/requested`;
	config.roles.roles.worker = { model: config.roles.default };
	const ai = new Ai({ config, models });
	return { context, ai, faux };
}

it.each(["role", "parent", "relentless", "default"] as const)(
	"uses the worker's model policy for side tasks (%s)",
	async (mode) => {
		const { ai, context, faux } = setup();
		const used: string[] = [];
		const record =
			(message: ReturnType<typeof fauxAssistantMessage>) =>
			(_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
				used.push(model.id);
				return message;
			};
		faux.setResponses([
			record(fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_not_found" })),
			record(fauxAssistantMessage("recovered")),
		]);
		ai.config.roles.roles.worker.pinned = mode === "role";
		const tool = createSubagentTool({
			ai,
			context,
			pinnedModel: mode === "parent" || mode === "relentless",
			relentless: mode === "relentless",
		});
		const result = await tool.execute("side", { task: "Read the module" });
		const canSwitch = mode === "default" || mode === "relentless";
		expect(used).toEqual(canSwitch ? ["requested", "alternative"] : ["requested"]);
		expect(Boolean(result.isError)).toBe(!canSwitch);
		expect(JSON.stringify(result.content)).toContain(canSwitch ? "recovered" : "model_not_found");
	},
);

it.each(["parent", "call"] as const)(
	"skips cancelled %s work without spending a slot or calling the model",
	async (mode) => {
		const { ai, context, faux } = setup();
		const aborted = AbortSignal.abort();
		const active = new AbortController();
		let parent = mode === "parent" ? aborted : active.signal;
		const tool = createSubagentTool({ ai, context, signal: () => parent, maxTotal: 1 });
		faux.setResponses([fauxAssistantMessage("the only request")]);
		const first = await tool.execute("a", { task: "do not start" }, mode === "call" ? aborted : undefined);
		expect(first.isError).toBe(true);
		expect(ai.cost.calls).toBe(0);
		parent = active.signal;
		const second = await tool.execute("b", { task: "should start" });
		expect(JSON.stringify(second.content)).toContain("the only request");
		expect(getEventListeners(parent, "abort")).toHaveLength(0);
	},
);

it.each(["parent", "call"] as const)("honors the %s signal through provider recovery", async (mode) => {
	const { ai, context, faux } = setup();
	const parent = new AbortController();
	const call = new AbortController();
	const controller = mode === "call" ? call : parent;
	const tool = createSubagentTool({ ai, context, signal: () => parent.signal });
	faux.setResponses([
		() => {
			setImmediate(() => controller.abort());
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 overloaded" });
		},
		fauxAssistantMessage("unwanted retry"),
	]);
	const result = await tool.execute("a", { task: "cancel during provider recovery" }, call.signal);
	expect(result.isError).toBe(true);
	expect(JSON.stringify(result.content)).toContain("cancelled");
	expect(ai.cost.calls).toBe(1);
	for (const signal of [parent.signal, call.signal]) expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

it("releases a delegation when cancellation occurs inside the start event", async () => {
	const { ai, context } = setup();
	const parent = new AbortController();
	const tool = createSubagentTool({
		ai,
		context,
		signal: () => parent.signal,
		onEvent(text) {
			if (text.includes("started")) parent.abort();
		},
	});
	expect((await tool.execute("a", { task: "stop" })).isError).toBe(true);
	expect(ai.cost.calls).toBe(0);
});

it("shares admissions between workers without refunding cancelled or failed children", async () => {
	const { ai, context, faux } = setup();
	const controller = new MissionController();
	const events: SubagentLifecycle[] = [];
	const pool = new SubagentPool({ maxTotal: 2, maxConcurrent: 1 });
	const next = () =>
		createSubagentTool({
			ai,
			context,
			pool,
			controller,
			onChild(event) {
				events.push(event);
				if (event.status === "spawned" && event.ordinal === 1) {
					expect(controller.cancelSubagent(event.childId)).toBe(true);
					expect(controller.cancelSubagent(event.childId)).toBe(false);
				}
			},
		});
	expect((await next().execute("one", { task: "stop here", context: "private context" })).isError).toBe(true);
	expect(controller.cancelled).toBe(false);
	expect(ai.cost.calls).toBe(0);
	faux.setResponses([fauxAssistantMessage("private report")]);
	const second = await next().execute("two", { task: "inspect" });
	expect(second.isError).toBeUndefined();
	expect((await next().execute("three", { task: "too late" })).isError).toBe(true);
	expect(ai.cost.calls).toBe(1);
	expect(events.map((e) => [e.ordinal, e.status, e.reason, e.turns])).toEqual([
		[1, "spawned", undefined, 0],
		[1, "failed", "cancelled", 0],
		[2, "spawned", undefined, 0],
		[2, "settled", undefined, 1],
	]);
	expect(events[0].childId).toBe(events[1].childId);
	expect(events[2].childId).toBe(events[3].childId);
	expect(events[0].childId).not.toBe(events[2].childId);
	expect(controller.cancelSubagent(events[2].childId)).toBe(false);
	expect(JSON.stringify(events)).not.toContain("private");
});

it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 65])("refuses invalid limits (%s)", (limit) => {
	expect(() => new SubagentPool({ maxTotal: limit })).toThrow(RangeError);
	expect(() => new SubagentPool({ maxConcurrent: limit })).toThrow(RangeError);
});

it("marks provider, empty and unfinished reports as failures, then releases the only slot", async () => {
	const { ai, context, faux } = setup();
	const events: SubagentLifecycle[] = [];
	const tool = createSubagentTool({
		ai,
		context,
		maxConcurrent: 1,
		pinnedModel: true,
		onChild: (event) => events.push(event),
	});
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_not_found" }),
		fauxAssistantMessage(" "),
		fauxAssistantMessage("half", { stopReason: "length" }),
		...Array.from({ length: 3 }, () => fauxAssistantMessage([fauxToolCall("ls", {})])),
		fauxAssistantMessage("complete"),
	]);
	for (const reason of ["provider", "empty", "truncated", "turn_limit"]) {
		const result = await tool.execute(reason, { task: "inspect", maxTurns: 3 });
		expect(result.isError).toBe(true);
		expect(events.at(-1)).toMatchObject({ status: "failed", reason });
	}
	expect(events.at(-1)).toMatchObject({ turns: 3, toolCalls: 3 });
	expect((await tool.execute("last", { task: "inspect" })).isError).toBeUndefined();
	expect(events.at(-1)).toMatchObject({ status: "settled", ordinal: 5, turns: 1 });
});

it("correlates Quick child events without reporting a stopped worker and lets hosts disable delegation", async () => {
	const { ai, context, faux } = setup();
	const events: BedrockEvent[] = [];
	const options = { ai, ...context, onEvent: (event: BedrockEvent) => events.push(event) };
	const enabled = new QuickSession({ ...options, subagents: { maxTotal: 1 } });
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("subagent", { task: "read a module" })]),
		fauxAssistantMessage("child answer"),
		fauxAssistantMessage("parent answer"),
	]);
	await enabled.send("delegate");
	const children = events.filter((event) => event.type === "subagent");
	expect(children.map((e) => e.status)).toEqual(["spawned", "settled"]);
	expect(children[0]).toMatchObject({
		missionId: enabled.missionId,
		parentId: enabled.workerId,
		role: "worker",
		readOnly: false,
	});
	expect(events.filter((event) => event.type === "notice" && event.level === "warning")).toHaveLength(0);
	const disabled = new QuickSession({ ...options, subagents: false });
	expect(disabled.agent.state.tools?.some((tool) => tool.name === "subagent")).toBe(false);
});
