import { stripVTControlCharacters } from "node:util";
import { createId, type ToolCallCard, type WorkerActivity } from "@bedrock/protocol";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { FRAME_MS, MissionApp, MissionView, renderMission, renderStatus, VirtualTerminal } from "../src/index.ts";

const missionId = createId("mission");
const workerId = createId("worker");
const start = {
	type: "mission_start",
	missionId,
	goal: "Long prompt.\n".repeat(30),
	workspace: "/w",
	at: "t",
} as const;
const spin = /[◐◓◑◒]/;
const status = (view: MissionView, ms = 0, width = 40) =>
	stripVTControlCharacters(renderStatus(view, width, view.startedAt + ms)).trim();

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

it("rotates clockwise with a stable clock and phase row even during provider silence", () => {
	const view = new MissionView().apply(start);
	view.model = `long/provider-${"name".repeat(20)}`;
	view.status = "Stale scout message";
	view.apply({ type: "mission_phase", missionId, phase: "execute", at: "t" });
	expect([0, 1, 2, 3, 4].map((n) => status(view, FRAME_MS * n)[0]).join("")).toBe("◐◓◑◒◐");
	for (const width of [20, 34, 52, 110]) {
		const lines = renderMission(view, width, 12, { now: view.startedAt + 61_000 });
		expect(stripVTControlCharacters(lines[1])).toContain("Thinking · 1m01s");
		expect(lines.every((line) => !line.includes("\n") && visibleWidth(line) <= width)).toBe(true);
	}
});

it("shows only public activity and the current tool name, including overlapping calls", () => {
	const view = new MissionView().apply(start);
	const activity = (activity: WorkerActivity) =>
		view.apply({ type: "worker_activity", missionId, workerId, activity, at: "t" });
	for (const phase of ["waiting", "thinking"] as const) expect(status(activity(phase))).toContain("Thinking");
	expect(status(activity("retrying"))).toContain("Retrying");
	expect(status(activity("coding"))).toContain("Composing code");
	expect(status(activity("responding"))).toContain("Responding");
	const tool = (name: string, state: ToolCallCard["status"]) =>
		view.apply({
			type: "tool_call",
			missionId,
			at: "t",
			card: {
				workerId,
				toolCallId: name,
				name,
				status: state,
				label: "long\ncommand",
				args: { internal: "secret" },
				startedAt: "t",
			},
		});
	tool("bash", "running");
	expect(status(tool("read", "running"))).toBe("◐ Running read · 0s");
	expect(status(tool("read", "error"))).toBe("◐ Running bash · 0s");
	expect(status(tool("bash", "ok"))).toContain("Thinking");
	view.apply({ type: "mission_phase", missionId, phase: "verify", at: "t" });
	expect(status(view)).toContain("Checking");
});

it("schedules refreshes only during work and stops immediately on cancellation or error", () => {
	vi.useFakeTimers();
	vi.stubEnv("TERM", "xterm-256color");
	vi.stubEnv("BEDROCK_NO_ANIMATION", "0");
	const terminal = new VirtualTerminal(50, 16);
	const app = new MissionApp({ terminal, layout: "chat" });
	app.start();
	try {
		const request = vi.spyOn(app.tui, "requestRender");
		vi.advanceTimersByTime(500);
		expect(request).not.toHaveBeenCalled();
		app.setBusy(true);
		request.mockClear();
		vi.advanceTimersByTime(FRAME_MS * 3);
		expect(request).toHaveBeenCalledTimes(3);
		terminal.type("\x1b");
		expect(status(app.view)).toBe("Stopping…");
		request.mockClear();
		vi.advanceTimersByTime(500);
		expect(request).not.toHaveBeenCalled();
		app.setBusy(false, "interrupted");
		app.setBusy(true);
		expect(status(app.view)).toMatch(spin);
		app.setBusy(false, "error: offline");
		request.mockClear();
		vi.advanceTimersByTime(500);
		expect(status(app.view)).toBe("error: offline");
		expect(request).not.toHaveBeenCalled();
	} finally {
		app.stop();
	}
});

it.each([
	["TERM", "dumb"],
	["BEDROCK_NO_ANIMATION", "1"],
])("keeps a static indicator with an updating clock for %s", (key, value) => {
	vi.stubEnv(key, value);
	const app = new MissionApp({ terminal: new VirtualTerminal() });
	app.apply(start);
	expect(status(app.view)).toBe("● Thinking · 0s");
	expect(status(app.view, 1280)).toBe("● Thinking · 1s");
});
