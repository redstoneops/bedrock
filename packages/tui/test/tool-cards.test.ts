import { stripVTControlCharacters as strip } from "node:util";
import { createId, type ToolCallCard } from "@bedrock/protocol";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterAll, expect, it, vi } from "vitest";
import { MissionApp, MissionView, renderMission, VirtualTerminal } from "../src/index.ts";
import { plainToolCall, renderToolCard, toolDetails } from "../src/tool-cards.ts";

// Exercise the actual color codes even when the test runner inherits NO_COLOR.
vi.hoisted(() => {
	vi.stubEnv("NO_COLOR", "");
});
afterAll(() => {
	vi.unstubAllEnvs();
});

const workerId = createId("worker");
const missionId = createId("mission");
const startedAt = "2026-01-01T00:00:00Z";
const now = Date.parse(startedAt) + 1300;
const bash: ToolCallCard = {
	workerId,
	toolCallId: "same-id",
	name: "bash",
	label: "$ node check.cjs",
	args: { command: "RAW_ARGS" },
	status: "running",
	startedAt,
};
const edit: ToolCallCard = {
	workerId,
	toolCallId: "edit-1",
	name: "code",
	label: "edit calc.js · 1 change",
	reason: "Restore numeric addition.",
	status: "ok",
	args: { content: "RAW_CONTENT" },
	durationMs: 8,
	startedAt,
	diffStat: { additions: 1, deletions: 1 },
	preview: [
		"--- a/calc.js",
		"+++ b/calc.js",
		"@@ -1,3 +1,3 @@",
		" function sum(a, b) {",
		"-  return a - b;",
		"+  return a + b;",
		" }",
	],
};

it.each([24, 42, 105])("renders readable metadata and colored edits at %i columns", (width) => {
	const lines = renderToolCard(edit, width, "", false, now);
	const visible = strip(lines.join("\n"));
	expect(visible).toContain("code  edit calc.js");
	expect(visible).toContain("+1 -1");
	expect(visible).toContain("8ms");
	expect(visible).toContain("Restore numeric");
	expect(lines.join("\n")).toContain("\x1b[31m-  return a - b;");
	expect(lines.join("\n")).toContain("\x1b[32m+  return a + b;");
	expect(visible).not.toMatch(/RAW_CONTENT|@@/);
	expect(lines.every((line) => visibleWidth(line) <= width && !line.includes("\n"))).toBe(true);
});

it("distinguishes previews and shows both sides of a large replacement", () => {
	const preview = ["-one", "-two", "-three", "-four", "-five", "+fix"];
	const text = strip(renderToolCard({ ...edit, args: { dryRun: true }, preview }, 72, "", false, now).join("\n"));
	expect(text).toContain("code  preview edit calc.js");
	expect(text).toContain("-one");
	expect(text).toContain("+fix");
});

it("keeps the latest output, preserves the start time and separates identical call IDs across workers", () => {
	const other = createId("worker");
	const view = new MissionView();
	const call = (card: ToolCallCard) => view.apply({ type: "tool_call", missionId, card, at: startedAt });
	const progress = (workerId: ToolCallCard["workerId"], text: string) =>
		view.apply({ type: "tool_progress", missionId, workerId, toolCallId: bash.toolCallId, preview: [text], at: "t" });
	call(bash);
	call({ ...bash, workerId: other });
	progress(workerId, "first");
	progress(other, "second");
	expect(view.conversation.map((line) => line.card?.preview)).toEqual([["first"], ["second"]]);
	expect(view.conversation[0].card?.startedAt).toBe(startedAt);
	expect(bash.preview).toBeUndefined();
	expect(strip(toolDetails(view, "", 54, now).join("\n"))).toContain("1.3s");
	const preview = ["exit 0 · 1300ms", "Test start", "Case one", "Case two", "2/2 passed"];
	call({ ...bash, status: "ok", startedAt: "t", durationMs: 1300, exitCode: 0, preview });
	progress(workerId, "late progress");
	call({ ...bash, workerId: other, status: "error", durationMs: 11, exitCode: 2, head: "Invalid arguments" });
	expect(view.conversation).toHaveLength(2);
	expect(view.conversation[0].card?.startedAt).toBe(startedAt);
	const screen = strip(renderMission(view, 64, 25, { now }).join("\n"));
	expect(screen).toContain("exit 0");
	expect(screen).toContain("exit 2");
	expect(screen).toContain("Invalid arguments");
	expect(screen).toContain("2/2 passed");
	expect(screen).not.toMatch(/late progress|Test start|RAW_ARGS/);
});

it("strips terminal controls and hides raw arguments even on expanded calls", () => {
	const card = {
		...bash,
		label: "$ echo \x1b[2Jvisible",
		reason: "Hi\r\n\x1b]0;title\x07there.",
		preview: ["\x1b[31mtext\x1b[0m\u202e\x07"],
	};
	for (const expanded of [true, false]) {
		const lines = renderToolCard(card, 54, "", expanded, now);
		const output = lines.join("\n");
		expect(output).not.toMatch(/RAW_ARGS|\x1b\[2J|title|\x07|\u202e|\r/);
		expect(strip(output)).toContain("text");
	}
});

it.each(["mission", "chat"] as const)("opens and filters /tools in %s, including live progress", (layout) => {
	const terminal = new VirtualTerminal(80, 22);
	const app = new MissionApp({ terminal, layout, tickMs: 0 });
	const submit = (text: string) => {
		for (const char of text) terminal.type(char);
		terminal.type("\r");
		app.tui.renderNow(true);
	};
	app.start();
	try {
		app.apply({ type: "tool_call", missionId, card: edit, at: startedAt });
		app.apply({ type: "tool_call", missionId, card: bash, at: startedAt });
		submit("/tools code");
		const output = terminal.screen().join("\n");
		expect(output).toContain("TOOL CALLS");
		expect(output).toContain("@@ -1,3 +1,3 @@");
		expect(output).not.toContain("check.cjs");
		terminal.type("\x1b");
		submit("/tools bash");
		app.apply({
			type: "tool_progress",
			missionId,
			workerId,
			toolCallId: bash.toolCallId,
			preview: ["progress arrived"],
			at: "t",
		});
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("progress arrived");
		expect(app.view.panel?.lines.join("\n")).not.toContain("calc.js");
		terminal.type("\x1b");
		expect(app.view.panel).toBeUndefined();
	} finally {
		app.stop();
	}
});

it("keeps the running duration current during a silent command without rebuilding finished previews", () => {
	const view = new MissionView();
	const stamp = Date.parse(startedAt);
	const previous = { ...bash, toolCallId: "previous", status: "ok" as const, durationMs: 45 };
	let reads = 0;
	Object.defineProperty(previous, "preview", {
		get() {
			reads += 1;
			return ["Older output"];
		},
	});
	view.apply({ type: "tool_call", missionId, card: previous, at: startedAt });
	view.apply({ type: "tool_call", missionId, card: bash, at: startedAt });
	view.panel = { title: "TOOL CALLS", lines: [], offset: 0, toolsQuery: "" };
	const render = (elapsed: number) => strip(renderMission(view, 80, 22, { now: stamp + elapsed }).join("\n"));
	expect(render(0)).toContain("Older output");
	const count = reads;
	expect(render(2350)).toContain("2.4s");
	expect(reads).toBe(count);
	expect(render(3500)).toContain("3.5s");
	expect(reads).toBe(count);
});

it.each([
	[
		"node",
		[
			"throw error;",
			"AssertionError [ERR_ASSERTION]: item total",
			"31 !== 42",
			"at orders.cjs:4:3",
			"actual: 31,",
			"expected: 42,",
			"diff: 'simple'",
			"}",
			"Node.js v26",
		],
		["AssertionError", "actual: 31", "expected: 42"],
	],
	[
		"typescript",
		["src/orders.ts(24,6): error TS2345: wrong type", "Found 1 error.", "npm run failed", "footer"],
		["error TS2345"],
	],
	[
		"python",
		['File "totals.py", line 9', "ValueError: bad amount", "0.1s", "summary", "footer"],
		['File "totals.py"', "ValueError: bad amount"],
	],
	[
		"rust",
		["error[E0308]: mismatched types", "  --> lib.rs:7:3", "build failed", "footer"],
		["error[E0308]", "lib.rs:7:3"],
	],
	[
		"diff",
		["AssertionError: values differ", "+ actual - expected", "+ 4", "- 8", "at verify.js:8", "}", "footer"],
		["values differ", "+ 4", "- 8"],
	],
	["shell", ["before", "x", "y", "z"], ["x", "y", "z"]],
] as const)("shows the %s failure before boilerplate in both plain and terminal cards", (_, preview, expected) => {
	const card: ToolCallCard = { ...bash, status: "error", exitCode: 1, preview: [...preview] };
	const plain = plainToolCall(card);
	const tui = strip(renderToolCard(card, 82, "", false, now).join("\n"));
	for (const line of expected) {
		expect(plain).toContain(line);
		expect(tui).toContain(line);
	}
	expect(plain.split("\n").length).toBeLessThanOrEqual(4);
	expect(plain + tui).not.toContain("footer");
	expect(strip(renderToolCard(card, 82, "", true, now).join("\n"))).toContain(preview.at(-1));
});

it("does not diagnose text from a passing command", () => {
	const card: ToolCallCard = { ...bash, status: "ok", exitCode: 0, preview: ["Error: example", "done", "ok"] };
	expect(plainToolCall(card)).not.toContain("example");
});

it("never attributes a second assertion's values to the first error", () => {
	const preview = [
		"TypeError: bad input",
		"at a.js:2:1",
		"AssertionError: different test",
		"actual: 3",
		"expected: 5",
	];
	const plain = plainToolCall({ ...bash, status: "error", exitCode: 1, preview });
	expect(plain).toContain("TypeError: bad input");
	expect(plain).toContain("a.js:2");
	expect(plain).not.toMatch(/actual: 3|expected: 5/);
});
