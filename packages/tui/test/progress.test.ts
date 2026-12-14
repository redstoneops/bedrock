import { stripVTControlCharacters as strip } from "node:util";
import { type CheckFeedback, createId, type ToolCallCard } from "@bedrock/protocol";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { MissionApp, MissionView, renderMission, reviewDetails, VirtualTerminal } from "../src/index.ts";
import { progressPanel } from "../src/progress.ts";

const missionId = createId("mission");
const workerId = createId("worker");
const base = { missionId, workerId, at: "t" };
const start = { type: "mission_start", goal: "Repair calc.js", workspace: "/project", missionId, at: "t" } as const;
const card: ToolCallCard = {
	workerId,
	toolCallId: "1",
	name: "code",
	status: "running",
	startedAt: "t",
	label: "edit calc.js",
	reason: "Restore addition",
	args: {},
};
const call = (change: Partial<ToolCallCard>) =>
	({ type: "tool_call", missionId, card: { ...card, ...change }, at: "t" }) as const;
const check = (status: CheckFeedback["status"], attempt = 1) =>
	({
		type: "check_feedback",
		...base,
		feedback: { command: "node check.cjs", status, attempt, exitCode: status === "failed" ? 1 : 0 },
	}) as const;

it("keeps the current tool or last result in view, and times provider silence without guessing progress", () => {
	const view = new MissionView().apply(start).apply(call({})).apply(check("failed"));
	const rows = (delay: number) => renderMission(view, 100, 22, { now: view.progress.updatedAt + delay }).map(strip);
	expect(rows(0)[1]).toContain("Failed  node check.cjs");
	expect(rows(0)[1]).toContain("/progress");
	expect(rows(0)[2]).toContain("edit calc.js · Restore addition");
	expect(rows(13_000)[2]).toContain("No update for 13s");
	view.apply(call({ status: "ok" })).apply(check("recheck"));
	expect(rows(0)[1]).toContain("Recheck");
	expect(rows(0)[2]).toContain("Last");
	expect(rows(0)[2]).toContain("1 call · 1 edit");
	view.apply(check("recovered", 2));
	expect(rows(0)[1]).toContain("Recovered");
	expect(rows(0)[1]).not.toMatch(/PASSED|%/);
	expect(strip(renderMission(view, 46, 15)[1])).toContain("✓ Recovered");
	for (const width of [20, 34, 50, 70, 105]) {
		const lines = renderMission(view, width, 10);
		expect(lines).toHaveLength(10);
		expect(lines.every((line) => !line.includes("\n") && visibleWidth(line) <= width)).toBe(true);
	}
});

it("counts actual successful edits separately from previews, errors and no-op calls", () => {
	const view = new MissionView().apply(start);
	view.apply(call({ status: "ok", args: { dryRun: true }, label: "preview edit calc.js" }));
	view.apply(call({ status: "error", label: "bad edit" }));
	view.apply(call({ status: "ok", diffStat: { additions: 0, deletions: 0 } }));
	view.apply(call({ status: "ok", diffStat: { additions: 1, deletions: 1 } }));
	expect(view.progress).toMatchObject({ calls: 4, edits: 1, errors: 1 });
	view.apply({
		type: "gate_compiled",
		missionId,
		at: "t",
		gateId: createId("gate"),
		checks: 1,
		version: 1,
		checkList: [{ name: "build", command: "npm run build", holdout: false }],
	});
	view.apply(check("passed"));
	view.todos = [{ text: "Review edge cases", status: "pending" }];
	const panel = strip(progressPanel(view, 90).join("\n"));
	expect(panel).toContain("INDEPENDENT CHECKS");
	expect(panel).toContain("□ build · pending");
	expect(panel).toContain("□ Review edge cases");
	expect(panel).not.toContain("PASSED");
	expect(
		reviewDetails({
			summary: "done",
			files: [],
			commands: [{ command: "node check.cjs", exitCode: 0, attempts: 2 }],
		}),
	).toContain("  [exit 0] node check.cjs · 2 runs");
});

it.each(["mission", "chat"] as const)("updates /progress during %s and resets for new work", (layout) => {
	const terminal = new VirtualTerminal(94, 26);
	const app = new MissionApp({ terminal, layout, tickMs: 0 });
	app.start();
	try {
		if (layout === "mission") app.apply(start);
		else app.setBusy(true);
		app.apply(call({ status: "ok", preview: ["HIDDEN_LOG"], args: { value: "RAW_ARGS" } }));
		app.apply(check("failed"));
		for (const key of "/progress\r") terminal.type(key);
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("Failed  node check.cjs");
		app.apply(check("recovered", 2));
		app.tui.renderNow(true);
		const text = terminal.screen().join("\n");
		expect(text).toContain("Recovered  node check.cjs · exit 0 · attempt 2");
		expect(text).toContain("/tools");
		if (layout === "mission") expect(text).toContain("/proof");
		expect(text).not.toMatch(/HIDDEN_LOG|RAW_ARGS|PASSED/);
		terminal.type("\x1b");
		app.setBusy(false, "ready");
		app.setBusy(true);
		expect(app.view.progress).toMatchObject({ calls: 0, edits: 0, errors: 0, recent: [] });
		expect(app.view.progress.checks.size).toBe(0);
	} finally {
		app.stop();
	}
});

it("waits for public text and counts each worker's current block independently", () => {
	const view = new MissionView().apply(start).apply(call({ status: "ok" }));
	const second = createId("worker");
	const stream = (text: string, append = true, id = workerId) =>
		view.apply({ type: "assistant_delta", ...base, workerId: id, text, append });
	const detail = (delay = 0) => strip(renderMission(view, 60, 18, { now: view.progress.updatedAt + delay })[2]);
	view.apply({ type: "worker_activity", ...base, activity: "responding" });
	stream("", false);
	expect(detail()).toContain("Waiting for first text");
	expect(detail()).not.toContain("Last");
	stream("á");
	expect(detail()).toContain("Receiving reply · 1 char");
	stream("🎵");
	expect(detail()).toContain("Receiving reply · 2 chars");
	stream("Hello", false, second);
	expect(detail()).toContain("Receiving reply · 5 chars");
	stream("!");
	expect(detail()).toContain("Receiving reply · 3 chars");
	expect(detail(12400)).toContain("No update for 12s");
	stream("text", false);
	expect(detail()).toContain("Receiving reply · 4 chars");
	stream("😀".slice(0, 1));
	stream("😀".slice(1));
	expect(detail()).toContain("Receiving reply · 5 chars");
	view.apply({ type: "worker_activity", ...base, activity: "thinking" });
	expect(detail()).not.toContain("chars");
	view.beginWork();
	view.apply({ type: "worker_activity", ...base, activity: "responding" });
	expect(detail()).toContain("Waiting for first text");
});

it("keeps observed provider retries separate from tool failures through recovery", () => {
	const view = new MissionView().apply(start).apply(call({ status: "ok" }));
	const retry = { type: "worker_activity", ...base, activity: "retrying" } as const;
	view.apply(retry);
	const lines = renderMission(view, 60, 18, { now: view.progress.updatedAt + 2200 }).map(strip);
	expect(lines[1]).toContain("Retrying");
	expect(lines[2]).toContain("Provider retry · 2s elapsed");
	const progress = () => progressPanel(view, 60).map(strip).join("\n");
	expect(progress()).toContain("0 tool errors");
	expect(progress()).toContain("Provider retries: 1");
	view.apply({ type: "worker_activity", ...base, activity: "waiting" });
	view.apply(retry);
	view.apply({ type: "worker_activity", ...base, activity: "responding" });
	view.endWork();
	expect(progress()).toContain("Provider retries: 2");
	view.beginWork();
	expect(progress()).not.toContain("Provider retries");
});

it("prefers a new coding phase to an older action and keeps active tools first", () => {
	const view = new MissionView().apply(start).apply(call({ status: "ok" }));
	const detail = () => strip(renderMission(view, 60, 18)[2]);
	view.apply({ type: "worker_activity", ...base, activity: "coding" });
	expect(detail()).toContain("Preparing an edit");
	view.apply(call({ toolCallId: "second", label: "edit app.ts" }));
	view.apply({ type: "worker_activity", ...base, activity: "retrying" });
	expect(detail()).toContain("edit app.ts");
});
