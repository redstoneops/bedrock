import { expect, it } from "vitest";
import { MissionApp, VirtualTerminal } from "../src/index.ts";

it.for(["chat", "mission"] as const)(
	"keeps drafts local until the %s interrupt finishes",
	(layout, { onTestFinished }) => {
		const terminal = new VirtualTerminal(60, 18);
		const submitted: string[] = [];
		const history: string[] = [];
		const app = new MissionApp({
			terminal,
			layout,
			tickMs: 0,
			onSubmit: (text) => submitted.push(text),
			onHistory: (text) => history.push(text),
		});
		onTestFinished(() => app.stop());
		app.start();
		app.setBusy(true);
		terminal.type("\x03");
		terminal.type("\x03");
		const text = Array.from({ length: 25 }, (_, i) => `Review ${i}`).join("\n");
		terminal.type(`\x1b[200~${text}\x1b[201~`);
		const compact = app.editor.getText();
		expect(compact).toContain("[paste #");
		terminal.type("\r");
		expect(app.editor.getText()).toBe(compact);
		expect(submitted).toEqual([]);
		expect(history).toEqual([]);
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("Enter to send when idle");
		app.setBusy(false, "interrupted");
		expect(submitted).toEqual([]);
		terminal.type("\r");
		expect(submitted).toEqual([text]);
		expect(history).toEqual([text]);
	},
);

it("sends a single cancellation while waiting for the same turn to stop", ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(60, 18);
	let interrupts = 0;
	let exits = 0;
	const app = new MissionApp({
		terminal,
		tickMs: 0,
		onInterrupt: () => interrupts++,
		onQuit: () => exits++,
	});
	onTestFinished(() => app.stop());
	app.start();
	app.setBusy(true);
	terminal.type("\x03");
	terminal.type("\x03");
	expect(app.view.interrupted).toBe(true);
	terminal.type("\x03");
	expect(app.view.interruptHint).toBeUndefined();
	terminal.type("\x03");
	terminal.type("\x1b");
	expect(interrupts).toBe(1);
	expect(exits).toBe(0);
	app.setBusy(false);
	terminal.type("\x03");
	expect(app.view.interruptHint).toContain("to quit");
	expect(exits).toBe(0);
});

it("expires a pending interrupt when a side reply finishes", ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(60, 18);
	const app = new MissionApp({ terminal, tickMs: 0 });
	onTestFinished(() => app.stop());
	app.start();
	app.setSideChatBusy(true);
	terminal.type("\x03");
	expect(app.view.interruptHint).toContain("interrupt");
	app.setSideChatBusy(false);
	expect(app.view.interruptHint).toBeUndefined();
	terminal.type("\x03");
	expect(app.view.interruptHint).toContain("to quit");
});

it("echoes quick steering once without finishing the running turn", ({ onTestFinished }) => {
	const submitted: string[] = [];
	const terminal = new VirtualTerminal(60, 18);
	const app = new MissionApp({ terminal, layout: "chat", tickMs: 0, onSubmit: (text) => submitted.push(text) });
	onTestFinished(() => app.stop());
	app.start();
	app.setBusy(true);
	const started = app.view.startedAt;
	for (const key of "Check UTC\r") terminal.type(key);
	app.tui.renderNow(true);
	expect(
		terminal
			.screen()
			.join("\n")
			.match(/\(steering\) Check UTC/g),
	).toHaveLength(1);
	expect(submitted).toEqual(["Check UTC"]);
	expect(app.view.startedAt).toBe(started);
	expect(app.view.busy).toBe(true);
});
