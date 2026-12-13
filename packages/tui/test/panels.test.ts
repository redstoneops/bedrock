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
