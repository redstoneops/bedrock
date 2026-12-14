import { stripVTControlCharacters } from "node:util";
import { type BedrockEvent, createId, type GateResult } from "@bedrock/protocol";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { MissionControl, MissionView, renderMission, renderProof, wrap } from "../src/index.ts";
import { livePanel } from "../src/live-panel.ts";

const missionId = createId("mission");

function gateResult(passed: boolean): GateResult {
	return {
		gateId: createId("gate"),
		gateVersion: 1,
		treeHash: "abc",
		startedAt: "t",
		finishedAt: "t",
		visible: [
			{ checkId: createId("check"), name: "build", status: "passed", durationMs: 12, startedAt: "t" },
			{
				checkId: createId("check"),
				name: "test_unicode",
				status: passed ? "passed" : "failed",
				durationMs: 40,
				startedAt: "t",
				failureReason: "assertion",
			},
		],
		holdout: [{ checkId: createId("check"), name: "holdout-1", status: "passed", durationMs: 5, startedAt: "t" }],
		invariantViolations: [],
		integrity: { changedPaths: [], protectedTouched: [], unjustified: [], suspicious: [], clean: true },
		passed,
		passRatio: passed ? 1 : 0.66,
	};
}

function populate(view: MissionView): MissionView {
	const workerId = createId("worker");
	const events: BedrockEvent[] = [
		{ type: "mission_start", missionId, goal: "port the parser to Rust", workspace: "/w", at: "t" },
		{
			type: "gate_compiled",
			missionId,
			gateId: createId("gate"),
			version: 1,
			checks: 2,
			checkList: [
				{ name: "build", command: "npm run build", holdout: false },
				{ name: "holdout-1", command: "(hidden)", holdout: true },
			],
			at: "t",
		},
		{
			type: "strategy_tree",
			missionId,
			at: "t",
			tree: {
				id: createId("strategy"),
				missionId,
				rootId: createId("strategy"),
				createdAt: "t",
				rationale: "r",
				nodes: {},
			},
		},
		{
			type: "worker_spawned",
			missionId,
			workerId,
			at: "t",
			spec: {
				missionId,
				strategyId: createId("strategy"),
				role: "worker",
				brief: "b",
				workspace: "/w",
				baseCommit: "c",
				turnCap: 120,
				kernel: false,
			},
		},
		{ type: "assistant_delta", missionId, workerId, text: "I will start with the lexer.", append: false, at: "t" },
		{
			type: "tool_call",
			missionId,
			at: "t",
			card: {
				toolCallId: "1",
				workerId,
				name: "edit",
				args: {},
				label: "edit src/lexer.rs",
				status: "ok",
				startedAt: "t",
				diffStat: { additions: 42, deletions: 3 },
			},
		},
		{
			type: "advisor_note",
			missionId,
			at: "t",
			note: { id: createId("entry"), workerId, tag: "concern", text: "test_unicode is skipped?", createdAt: "t" },
		},
		{ type: "mission_phase", missionId, phase: "execute", at: "t" },
		{
			type: "ledger_summary",
			missionId,
			at: "t",
			summary: {
				total: 23,
				byKind: {
					fact: 12,
					hypothesis: 4,
					decision: 2,
					evidence: 3,
					risk: 2,
					question: 0,
					artifact: 0,
					checkpoint: 0,
					candidate: 0,
				},
				openHypotheses: 4,
				risks: 2,
				unsupportedRatio: 0.2,
			},
		},
		{ type: "verification", missionId, workerId, level: 2, result: gateResult(true), at: "t" },
	];
	const treeEvent = events.find((event) => event.type === "strategy_tree");
	const treeData = treeEvent && treeEvent.type === "strategy_tree" ? treeEvent.tree : undefined;
	for (const event of events) view.apply(event);
	if (treeData) {
		const root = createId("strategy");
		view.strategy.rootId = root;
		view.strategy.nodes[root] = {
			id: root,
			title: "root",
			hypothesis: "port it",
			risks: [],
			status: "running",
			children: [],
		};
		const child = createId("strategy");
		view.strategy.nodes[child] = {
			id: child,
			parentId: root,
			title: "1.1 B incremental",
			hypothesis: "h",
			risks: [],
			status: "passed",
			children: [],
		};
		const milestone = createId("strategy");
		view.strategy.nodes[milestone] = {
			id: milestone,
			parentId: root,
			title: "M1 lexer compiles",
			hypothesis: "h",
			risks: [],
			status: "passed",
			children: [],
		};
		view.strategy.nodes[root].children = [milestone, child];
	}
	return view;
}

describe("MissionView", () => {
	it("projects events into state", () => {
		const view = populate(new MissionView());
		expect(view.goal).toBe("port the parser to Rust");
		expect(view.phase).toBe("execute");
		expect(view.workers.size).toBe(1);
		expect(view.gate).toHaveLength(3);
		expect(view.gatePassRatio).toBe(1);
		expect(view.ledger.total).toBe(23);
		expect(view.conversation.some((line) => line.kind === "advisor" && line.tag === "concern")).toBe(true);
		expect(view.conversation.some((line) => line.kind === "tool")).toBe(true);
	});

	it("appends streamed deltas to the same message", () => {
		const view = new MissionView();
		const workerId = createId("worker");
		view.apply({ type: "assistant_delta", missionId, workerId, text: "Hello ", append: false, at: "t" });
		view.apply({ type: "assistant_delta", missionId, workerId, text: "world", append: true, at: "t" });
		expect(view.conversation.at(-1)?.text).toBe("Hello world");
	});

	it("edits and submits steering, and handles control keys", () => {
		const view = new MissionView();
		expect(view.handleInput("t")).toBe("none");
		expect(view.handleInput("r")).toBe("none");
		view.handleInput("\u007f");
		expect(view.steering).toBe("t");
		expect(view.handleInput("\u000b")).toBe("none");
		expect(view.steering).toBe("");
		view.handleInput("t");
		expect(view.handleInput("\r")).toBe("submit");
		expect(view.submitSteering()).toBe("t");
		expect(view.handleInput("\u001b[A")).toBe("none");
		expect(view.steering).toBe("");
		expect(view.handleInput("\u001b")).toBe("interrupt");
	});

	it("renders the proof of work after the mission finishes", () => {
		const view = new MissionView();
		view.apply({
			type: "mission_finish",
			missionId,
			finalState: "partial",
			at: "t",
			proof: {
				missionId,
				finalState: "partial",
				summary: "Progress was real but incomplete: 66% of checks passed.",
				diffStat: { files: 2, additions: 10, deletions: 1 },
				evidence: [],
				unverified: ["windows behaviour"],
				risks: ["flaky test"],
				checkpoints: [],
				cost: { usd: 1.5, tokens: 9000, wallClockMs: 65_000 },
				createdAt: "t",
			},
		});
		const proof = renderProof(view, 100).join("\n");
		expect(proof).toContain("PARTIAL");
		expect(proof).toContain("windows behaviour");
		expect(proof).toContain("$1.50");
	});
});

describe("renderMission", () => {
	it("renders within 80x24 with no line wider than the viewport", () => {
		const view = populate(new MissionView());
		const lines = renderMission(view, 80, 24);
		expect(lines.length).toBeLessThanOrEqual(24);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		const text = lines.map((line) => stripVTControlCharacters(line)).join("\n");
		expect(text).toContain("Bedrock");
		expect(text).toContain("MILESTONES");
		expect(text).toContain("M1 lexer compiles");
		expect(text).toContain("1.1 B incremental");
		expect(text).toContain("GATE 3/3");
		expect(text).toContain("LEDGER");
		expect(text).toContain("edit src/lexer.rs");
		expect(text).toContain("concern:");
		expect(text).toContain("> ");
	});

	it("stacks panes on a narrow terminal", () => {
		const view = populate(new MissionView());
		const lines = renderMission(view, 40, 24);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		const text = lines.map((line) => stripVTControlCharacters(line)).join("\n");
		expect(text).toContain("GATE");
	});

	it("shows a locked holdout row when holdouts ran", () => {
		const view = populate(new MissionView());
		const text = renderMission(view, 100, 30)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(text).toContain("holdout-1");
		expect(text).toContain("▣ holdout");
	});
});

describe("MissionControl component", () => {
	it("clips every line to the given width and routes steering", () => {
		const control = new MissionControl(populate(new MissionView()));
		const steer: string[] = [];
		control.onSteer = (text) => steer.push(text);
		for (const char of "try approach B") control.handleInput(char);
		control.handleInput("\r");
		expect(steer).toEqual(["try approach B"]);
		const lines = control.render(60, 20);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
	});

	it("clears steering, renders the agent hub and reports interrupts", () => {
		const control = new MissionControl(populate(new MissionView()));
		let interrupted = false;
		control.onInterrupt = () => {
			interrupted = true;
		};
		control.handleInput("draft");
		control.handleInput("\u000b");
		expect(control.view.steering).toBe("");
		expect(control.view.expanded).toBe("none");
		control.view.expanded = "agents";
		expect(
			control
				.render(80, 24)
				.map((line) => stripVTControlCharacters(line))
				.join("\n"),
		).toContain("AGENTS");
		control.handleInput("\u001b");
		expect(interrupted).toBe(true);
	});
});

describe("wrap", () => {
	it("wraps on word boundaries and keeps explicit newlines", () => {
		expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
		expect(wrap("a\nb", 10)).toEqual(["a", "b"]);
	});
});

describe("pending gate rows", () => {
	it("shows compiled checks as pending before verification", () => {
		const view = new MissionView();
		view.apply({
			type: "gate_compiled",
			missionId,
			gateId: createId("gate"),
			version: 1,
			checks: 2,
			checkList: [
				{ name: "test", command: "npm test", holdout: false },
				{ name: "h", command: "(hidden)", holdout: true },
			],
			at: "t",
		});
		const text = renderMission(view, 100, 20)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(text).toContain("GATE 0/2");
		expect(text).toContain("· test");
	});
});

describe("transcript ergonomics", () => {
	it("shows a welcome screen with model and access before anything happens", () => {
		const view = new MissionView();
		view.model = "anthropic/claude-opus-5-5";
		view.access = "sandboxed · net ask";
		const text = renderMission(view, 100, 30)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(text).toContain("agents that stand on verified ground");
		expect(text).toContain("claude-opus-5-5");
		expect(text).toContain("sandboxed · net ask");
	});

	it("renders user messages as highlighted bubbles and scrolls back through history", () => {
		const view = new MissionView();
		view.layout = "chat";
		view.note("first question", "user");
		for (let index = 0; index < 60; index++) view.note(`line ${index}`);
		const live = renderMission(view, 80, 20)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(live).toContain("line 59");
		expect(live).not.toContain("first question");
		view.scroll = 1000;
		const top = renderMission(view, 80, 20)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(top).toContain("▌ first question");
		expect(top).toContain("more lines below");
		expect(view.scroll).toBeLessThan(1000);
	});

	it("renders a full-width Mission HUD without splitting the transcript", () => {
		const view = populate(new MissionView());
		const screen = renderMission(view, 100, 30)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(screen).toContain("MILESTONES");
		expect(screen).toContain("APPROACHES (1)");
		expect(screen).toContain("GATE 3/3");
		expect(screen).not.toContain("│");
	});

	it("splits into a right-hand Side Chat pane on wide terminals and stacks on narrow ones, within width", () => {
		const view = populate(new MissionView());
		view.sideChat = {
			open: true,
			focus: "sidechat",
			busy: false,
			messages: [
				{ role: "user", text: "why is worker 1 still running?" },
				{ role: "assistant", text: "It is testing **unicode** cases in the parser." },
			],
		};
		for (const width of [120, 72]) {
			const rows = renderMission(view, width, 28);
			expect(rows).toHaveLength(28);
			for (const row of rows) expect(visibleWidth(stripVTControlCharacters(row))).toBeLessThanOrEqual(width);
			const plain = rows.map((row) => stripVTControlCharacters(row)).join("\n");
			expect(plain).toContain("SIDE CHAT");
			expect(plain).toContain("why is worker 1 still running?");
			expect(plain).toContain("unicode cases in the parser.");
			if (width >= 90) expect(plain).toContain("│");
		}
	});

	it("shows the active global model inside both header badge and welcome SESSION card within width", () => {
		const view = new MissionView();
		view.model = "anthropic/claude-opus-4-6";
		view.access = "sandboxed · net ask";
		view.web = "search + fetch any public host";
		view.sessionLabel = "ses_123456 ⑂ fork";
		const rows = renderMission(view, 100, 30);
		for (const row of rows) expect(visibleWidth(stripVTControlCharacters(row))).toBeLessThanOrEqual(100);
		const screen = rows.map((row) => stripVTControlCharacters(row)).join("\n");
		expect(screen).toContain("SESSION");
		expect(screen).toContain("anthropic/claude-opus-4-6");
		expect(screen).toContain("(all roles)");
		expect(screen).toContain("ses_123456 ⑂ fork");
	});

	it("renders live TASKS progress strip from todo tool updates in both mission and chat layouts", () => {
		const view = populate(new MissionView());
		view.apply({
			type: "tool_call",
			missionId,
			at: "t",
			card: {
				toolCallId: "todo-1",
				workerId: createId("worker"),
				name: "todo",
				args: {
					items: [
						{ text: "reproduce carry overflow", status: "completed" },
						{ text: "implement Barrett reduction", status: "in_progress" },
						{ text: "run stress tests", status: "pending" },
					],
				},
				label: "todo (3 items)",
				status: "ok",
				startedAt: "t",
			},
		});
		const rows = renderMission(view, 100, 30);
		for (const row of rows) expect(visibleWidth(stripVTControlCharacters(row))).toBeLessThanOrEqual(100);
		const screen = rows.map((row) => stripVTControlCharacters(row)).join("\n");
		expect(screen).toContain("TASKS");
		expect(screen).toContain("1/3");
		expect(screen).toContain("implement Barrett reduction");
	});
});

it("keeps first-run actions and permission warnings on short screens", () => {
	for (const [width, height] of [
		[36, 10],
		[50, 12],
		[80, 16],
		[100, 24],
		[130, 30],
	]) {
		const view = new MissionView();
		view.access = "NO SANDBOX";
		view.accessWarning = "warning: no sandbox";
		const rows = renderMission(view, width, height);
		expect(rows).toHaveLength(height);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		const screen = stripVTControlCharacters(rows.join("\n"));
		expect(screen).toContain("/login");
		expect(screen).toContain("/model");
		expect(screen).toContain("warning: no sandbox");
		expect(screen).not.toContain("facts 0");
	}
});

it("separates a completed report from checks pending on the next candidate", () => {
	const view = populate(new MissionView());
	const phase = (phase: "verify" | "execute" | "select") =>
		view.apply({ type: "mission_phase", missionId, phase, at: "t" });
	const workerId = createId("worker");
	const finish = (passed: boolean) =>
		view.apply({ type: "verification", missionId, workerId, level: 2, result: gateResult(passed), at: "t" });
	const panel = () => livePanel(view, "checks").lines.join("\n");
	phase("select");
	phase("execute");
	phase("verify");
	expect(view.gatePassRatio).toBe(0);
	expect(view.gate.every((row) => row.status === "not_run" && row.durationMs === undefined)).toBe(true);
	expect(panel()).toContain("[pending] build");
	expect(panel()).toContain("PREVIOUS REPORT");
	expect(panel()).toContain("[passed] test_unicode · 40 ms");
	expect(panel()).not.toContain("holdout-1");
	const hud = renderMission(view, 60, 18).map(stripVTControlCharacters).join("\n");
	expect(hud).toContain("GATE 0/3");
	expect(hud).not.toContain("GATE 3/3");
	finish(false);
	expect(panel()).toContain("[failed] test_unicode");
	expect(panel()).not.toMatch(/PREVIOUS REPORT|pending/);
	phase("select");
	phase("verify");
	expect(panel()).toContain("PREVIOUS REPORT");
	const skipped = gateResult(false);
	skipped.holdout[0].status = "not_run";
	view.apply({ type: "verification", missionId, workerId, level: 2, result: skipped, at: "t" });
	expect(panel()).toContain("[not_run] holdout");
	expect(panel()).not.toContain("PREVIOUS REPORT");
	view.reset();
	expect(panel()).not.toContain("PREVIOUS REPORT");
});

it("keeps the mode and spend legible when a model name competes for space", () => {
	const view = new MissionView();
	view.goal = "quick";
	view.layout = "chat";
	view.model = "auto (anthropic/claude-sonnet-5)";
	for (const width of [60, 100]) {
		const header = renderMission(view, width, 18)[0];
		expect(stripVTControlCharacters(header)).toContain("Bedrock · quick");
		expect(stripVTControlCharacters(header)).toContain("$0.00");
		expect(visibleWidth(header)).toBe(width);
	}
	view.layout = "mission";
	view.goal = "Review changes";
	view.phase = "execute";
	view.budgetUsd = 20;
	view.model = "script/scripted";
	const header = stripVTControlCharacters(renderMission(view, 60, 18)[0]);
	expect(header).toContain("Bedrock · execute");
	expect(header).toContain("script/scripted");
	expect(header).toContain("$0.00/$20.00");
});

it("keeps the phase legible and aligns CJK model names within the header", () => {
	const view = new MissionView();
	view.model = "模型/蒸馏版";
	const headline = (width: number) => renderMission(view, width, 18)[0];
	expect(visibleWidth(headline(60))).toBe(60);
	expect(stripVTControlCharacters(headline(60)).trimEnd()).toMatch(/模型\/蒸馏版$/);
	view.phase = "execute";
	view.goal = "Review changes";
	view.budgetUsd = 20;
	view.costUsd = 1.3;
	view.model = `long-provider/${"模型".repeat(14)}`;
	for (const width of [22, 36, 48, 60, 80, 120]) {
		const header = headline(width);
		const plain = stripVTControlCharacters(header);
		expect(visibleWidth(header)).toBe(width);
		expect(plain).toContain("Bedrock · execute");
		if (width >= 36) expect(plain).toContain("$1.30/$20.00");
		if (width >= 120) {
			expect(plain).toContain("Review changes");
			expect(plain).toContain("模型".repeat(14));
			expect(plain).toContain("▱");
		}
	}
});

it.each(["main", "side"] as const)("keeps very large pastes scrollable in the %s pane", (pane) => {
	const view = new MissionView();
	const text = `START-OF-PASTE\n${"x\n".repeat(150_000)}END-OF-PASTE`;
	view.layout = "chat";
	if (pane === "side") {
		view.sideChat.open = true;
		view.sideChat.focus = "sidechat";
		view.sideChat.messages.push({ role: "user", text });
	} else {
		view.conversation.push({ kind: "user", text });
	}
	const screen = (offset: number, width: number) => {
		if (pane === "side") view.sideChat.scroll = offset;
		else view.scroll = offset;
		const rows = renderMission(view, width, 18);
		expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
		return stripVTControlCharacters(rows.join("\n"));
	};
	expect(screen(0, 60)).toContain("END-OF-PASTE");
	expect(screen(200_000, 60)).toContain("START-OF-PASTE");
	expect(screen(0, 100)).toContain("END-OF-PASTE");
});
