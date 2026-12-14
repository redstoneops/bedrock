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
	vi.stubEnv("BEDROCK_REDUCED_MOTION", "0");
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

it("moves a fixed-size pulse only in space left over after live metrics", () => {
	const view = new MissionView().apply(start);
	const line = (frame: number, width = 60) =>
		stripVTControlCharacters(renderMission(view, width, 18, { now: view.startedAt + frame * FRAME_MS })[1]);
	const frames = Array.from({ length: 21 }, (_, i) => line(i));
	const taps = frames.map((row) => row.indexOf("◆"));
	expect(taps[0]).toBeGreaterThan(0);
	expect(taps[0]).toBe(taps[20]);
	for (let i = 1; i < taps.length; i++) expect(Math.abs(taps[i] - taps[i - 1])).toBe(1);
	for (const row of frames) {
		expect(visibleWidth(row)).toBe(60);
		expect(row.indexOf("▪")).toBe(frames[0].indexOf("▪"));
		expect(row).toMatch(/Thinking · \ds/);
		expect(row.endsWith(" /progress")).toBe(true);
	}
	expect(line(0, 40)).not.toContain("▪");
	view.sideChat.open = true;
	view.sideChat.focus = "sidechat";
	expect(line(0)).toContain("SIDE CHAT · Ctrl+O main");
	expect(line(0)).not.toContain("▪");
	expect(line(0, 100)).toContain("▪");
	view.question = "Continue?";
	expect(line(2, 100)).toContain("Continue?");
	expect(line(2, 100)).not.toContain("▪");
});

it("leaves the clock running once per second with reduced motion", () => {
	vi.useFakeTimers();
	vi.stubEnv("BEDROCK_REDUCED_MOTION", "1");
	vi.stubEnv("BEDROCK_NO_ANIMATION", "0");
	vi.stubEnv("TERM", "xterm-256color");
	const app = new MissionApp({ terminal: new VirtualTerminal(100, 32) });
	app.start();
	try {
		app.apply(start);
		const request = vi.spyOn(app.tui, "requestRender");
		expect(status(app.view, 0, 80)).toBe("● Thinking · 0s");
		vi.advanceTimersByTime(999);
		expect(request).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(request).toHaveBeenCalledTimes(1);
		expect(status(app.view, 1000, 80)).toBe("● Thinking · 1s");
	} finally {
		app.stop();
	}
});

it("samples reply counts on the existing ticker while text keeps streaming", () => {
	vi.useFakeTimers();
	const terminal = new VirtualTerminal(60, 18);
	const app = new MissionApp({ terminal, tickMs: FRAME_MS });
	app.start();
	try {
		app.apply(start);
		const stream = (text: string, append = true) =>
			app.apply({ type: "assistant_delta", missionId, workerId, text, append, at: "t" });
		const screen = () => {
			app.tui.renderNow(true);
			return terminal.screen().join("\n");
		};
		app.apply({ type: "worker_activity", missionId, workerId, activity: "responding", at: "t" });
		stream("", false);
		expect(screen()).toContain("Waiting for first text");
		stream("Hello");
		expect(screen()).toContain("5 chars");
		stream(" world");
		expect(screen()).toContain("Hello world");
		expect(screen()).toContain("5 chars");
		vi.advanceTimersByTime(FRAME_MS);
		expect(screen()).toContain("11 chars");
		stream("Next", false);
		expect(screen()).toContain("4 chars");
	} finally {
		app.stop();
	}
});

it("times side replies independently even with animation off and main work in progress", ({ onTestFinished }) => {
	vi.useFakeTimers();
	const terminal = new VirtualTerminal(60, 18);
	const app = new MissionApp({ terminal, tickMs: 0 });
	onTestFinished(() => app.stop());
	app.start();
	app.setBusy(true);
	vi.advanceTimersByTime(50_000);
	terminal.type("\x0f");
	app.setSideChatBusy(true);
	const screen = () => {
		app.tui.renderNow(true);
		return terminal.screen().join("\n");
	};
	expect(screen()).toContain("SIDE CHAT ● · 0s");
	vi.advanceTimersByTime(2300);
	expect(screen()).toContain("SIDE CHAT ● · 2s");
	app.setSideChatBusy(true);
	expect(screen()).toContain("SIDE CHAT ● · 0s");
	app.setSideChatBusy(false);
	expect(screen()).not.toContain("SIDE CHAT ● ·");
});

it("keeps a pending side reply visible after closing the pane without borrowing a main timer", ({ onTestFinished }) => {
	vi.useFakeTimers();
	const terminal = new VirtualTerminal(60, 18);
	const app = new MissionApp({ terminal, tickMs: 0 });
	onTestFinished(() => app.stop());
	app.start();
	const screen = () => {
		app.tui.renderNow(true);
		return terminal.screen().join("\n");
	};
	terminal.type("\x0f");
	app.setSideChatBusy(true);
	for (const key of "/sidechat close\r") terminal.type(key);
	expect(app.view.sideChat.open).toBe(false);
	vi.advanceTimersByTime(2400);
	expect(screen()).toContain("SIDE CHAT · 2s");
	expect(screen()).toContain("/sidechat");
	app.setBusy(true);
	vi.advanceTimersByTime(1000);
	expect(screen()).toContain("Thinking · 1s");
	expect(screen()).toContain("SIDE CHAT · 3s");
	app.setSideChatBusy(false);
	expect(screen()).not.toContain("SIDE CHAT ·");
	app.setBusy(false, "ready");
	expect(screen()).toContain("ready");
});

it.for(["assistant", "notice"] as const)(
	"announces an unseen %s once without exposing the text",
	(role, { onTestFinished }) => {
		const terminal = new VirtualTerminal(60, 18);
		const app = new MissionApp({ terminal, tickMs: 0 });
		onTestFinished(() => app.stop());
		app.start();
		app.view.sideChat.messages.push({ role: "user", text: "Summarize" });
		app.setSideChatBusy(true);
		app.view.sideChat.messages.push({ role, text: "PRIVATE_BODY" });
		app.setSideChatBusy(false);
		const row = () => status(app.view, 0, 60);
		expect(row()).toContain(role === "assistant" ? "reply ready" : "new notice");
		expect(row()).toContain("/sidechat");
		expect(row()).not.toContain("PRIVATE_BODY");
		terminal.type("\x0f");
		for (const key of "/sidechat close\r") terminal.type(key);
		expect(row()).not.toContain("SIDE CHAT");
	},
);
