import { createId } from "@bedrock/protocol";
import { describe, expect, it } from "vitest";
import { MissionApp, VirtualTerminal } from "../src/index.ts";

function setup(width = 48, height = 16) {
	const terminal = new VirtualTerminal(width, height);
	const app = new MissionApp({ terminal, tickMs: 0, layout: "chat" });
	app.start();
	const redraw = () => {
		app.tui.renderNow(true);
		return terminal.screen().join("\n");
	};
	const send = (command: string) => {
		for (const key of `${command}\r`) terminal.type(key);
		return redraw();
	};
	return { app, terminal, redraw, send };
}

describe("panel navigation", () => {
	it.for([true, false])("reaches every row with side chat open, busy=%s", async (busy, { onTestFinished }) => {
		const { app, terminal, redraw, send } = setup();
		onTestFinished(() => app.stop());
		app.setBusy(busy);
		send("/sidechat");
		const lines = Array.from({ length: 36 }, (_, index) => `entry-${index}.`);
		app.showPanel("Results", lines);
		const seen = new Set<string>();
		for (let i = 0; i < lines.length; i++) {
			const screen = redraw();
			for (const line of lines) if (screen.includes(line)) seen.add(line);
			if (screen.includes("entry-35.")) break;
			terminal.type("\x1b[6~");
		}
		expect([...seen]).toEqual(lines);
		terminal.type("\x1b[H");
		expect(redraw()).toContain("entry-0.");
		terminal.type("\x1b[F");
		expect(redraw()).toContain("entry-35.");
		terminal.type("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(redraw()).toContain("SIDE CHAT");
		expect(app.view.sideChat.focus).toBe("sidechat");
	});

	it("clamps the panel offset after a taller resize", ({ onTestFinished }) => {
		const { app, terminal, redraw } = setup();
		onTestFinished(() => app.stop());
		app.showPanel(
			"Reports",
			Array.from({ length: 30 }, (_, index) => `entry-${index}.`),
		);
		redraw();
		terminal.type("\x1b[F");
		expect(redraw()).toContain("entry-29.");
		terminal.resize(48, 22);
		expect(redraw()).toContain("entry-29.");
		terminal.type("\x1b[A");
		expect(redraw()).not.toContain("entry-29.");
	});
});

describe("panel width", () => {
	it("uses wrapped rows for paging and reflows both ways", ({ onTestFinished }) => {
		const { app, terminal, redraw } = setup(32, 14);
		onTestFinished(() => app.stop());
		const records = Array.from(
			{ length: 9 },
			(_, i) => `Item ${i}: an unusually long line that names a file アカウント-${i}.mjs`,
		);
		app.showPanel("Paths", records);
		const found = new Set<number>();
		for (let i = 0; i < 10; i++) {
			const screen = redraw();
			for (const match of screen.matchAll(/-(\d)\.mjs/g)) found.add(Number(match[1]));
			terminal.type("\x1b[6~");
		}
		expect([...found]).toEqual(records.map((_, i) => i));
		terminal.resize(100, 24);
		const wide = redraw();
		expect(wide).toContain("1–9/9");
		expect(wide).toContain("アカウント-8.mjs");
	});

	it("retains tool output after a terminal resize", ({ onTestFinished }) => {
		const { app, terminal, redraw, send } = setup(118, 24);
		onTestFinished(() => app.stop());
		app.apply({
			type: "tool_call",
			missionId: createId("mission"),
			at: "t",
			card: {
				toolCallId: "result",
				workerId: createId("worker"),
				name: "bash",
				args: { command: "RAW_ARGS" },
				label: "$ node check.cjs",
				status: "ok",
				startedAt: "t",
				exitCode: 0,
				preview: ["Armazenamento de medições em arquivos com várias colunas. Verifique a linha final. COMPLETE"],
			},
		});
		expect(send("/tools bash")).toContain("COMPLETE");
		terminal.resize(46, 20);
		const compact = redraw();
		expect(compact).toContain("COMPLETE");
		expect(compact).not.toContain("RAW_ARGS");
		terminal.resize(118, 24);
		expect(redraw()).toContain("1–2/2");
	});
});
