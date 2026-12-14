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

it.for([60, 100])("shows Esc for the active input layer at %i columns", async (width, { onTestFinished }) => {
	const terminal = new VirtualTerminal(width, width === 60 ? 18 : 32);
	const app = new MissionApp({ terminal, tickMs: 0, layout: "chat" });
	onTestFinished(() => app.stop());
	app.start();
	app.view.access = "LOCAL · no sandbox";
	app.setBusy(true);
	const footer = () => {
		app.tui.renderNow(true);
		return terminal.screen().find((row) => row.startsWith(" LOCAL · no sandbox"));
	};
	for (const key of "/progress\r") terminal.type(key);
	expect(footer()).toContain("Esc close panel");
	expect(footer()).not.toContain("Esc interrupt");
	terminal.type("\x1b");
	expect(app.view.interrupted).toBe(false);
	expect(footer()).toContain("Esc interrupt");
	const reply = app.ask("Port?");
	expect(footer()).toContain("Esc cancel");
	terminal.type("\x1b");
	await expect(reply).resolves.toBeUndefined();
	expect(app.view.interrupted).toBe(false);
	for (const key of "\x10goal") terminal.type(key);
	expect(footer()).toContain("Esc cancel");
});

it("keeps an explicit exit command available while cancellation is pending", ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(60, 18);
	let exited = false;
	const app = new MissionApp({
		terminal,
		tickMs: 0,
		onQuit: () => {
			exited = true;
		},
	});
	onTestFinished(() => app.stop());
	app.start();
	app.setBusy(true);
	terminal.type("\x1b");
	app.tui.renderNow(true);
	expect(terminal.screen().join("\n")).toContain("/quit");
	for (const key of "/quit\r") terminal.type(key);
	expect(exited).toBe(true);
});

it("preserves the live status, access and selection while resizing an unfiltered menu", async ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(100, 32);
	const app = new MissionApp({ terminal, tickMs: 0, layout: "chat" });
	onTestFinished(() => app.stop());
	app.start();
	app.view.access = "LOCAL · no sandbox";
	app.setBusy(true);
	app.editor.setText("Keep my draft");
	const items = Array.from({ length: 25 }, (_, i) => ({ label: `Route ${i}`, value: String(i) }));
	const answer = app.choose("Choose route", items);
	for (let i = 0; i < 12; i++) terminal.type("\x1b[B");
	for (const [cols, rows] of [
		[100, 32],
		[60, 18],
		[100, 32],
	]) {
		terminal.resize(cols, rows);
		app.tui.renderNow(true);
		const text = terminal.screen().join("\n");
		expect(text).toContain("Thinking");
		expect(text).toContain("LOCAL · no sandbox");
		expect(text).toContain("→ Route 12");
		expect(text).toContain("Keep my draft");
	}
	terminal.type("\r");
	await expect(answer).resolves.toBe("12");
});

it("keeps long command pickers clear of a three-line draft in a small window", ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(60, 18);
	const app = new MissionApp({ terminal, tickMs: 0, layout: "chat" });
	onTestFinished(() => app.stop());
	app.start();
	app.setBusy(true);
	app.view.access = "LOCAL · no sandbox";
	app.editor.setText("Review costs\nFollow up\nTest changes");
	terminal.type("\x10");
	app.tui.renderNow(true);
	const text = terminal.screen().join("\n");
	expect(text).toContain("Thinking");
	expect(text).toContain("Bedrock · commands");
	expect(text).toContain("LOCAL · no sandbox");
	expect(text).toContain("Review costs");
	expect(text).toContain("Test changes");
});

it("keeps a filtered choice and the prompt through a narrow resize", async ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(100, 32);
	const app = new MissionApp({ terminal, tickMs: 0, layout: "chat" });
	onTestFinished(() => app.stop());
	app.start();
	app.view.access = "LOCAL · no sandbox";
	app.editor.setText("Continue here");
	const answer = app.choose(
		"Providers",
		Array.from({ length: 25 }, (_, i) => ({
			value: `id${i}`,
			label: `Provider ${i}`,
			description: "Connect locally",
		})),
	);
	terminal.type("local");
	for (let i = 0; i < 4; i++) terminal.type("\x1b[B");
	for (const [cols, rows] of [
		[40, 16],
		[60, 18],
		[100, 32],
	]) {
		terminal.resize(cols, rows);
		app.tui.renderNow(true);
		const text = terminal.screen().join("\n");
		expect(text).toContain("local");
		expect(text).toContain("→ Provider 4");
		expect(text).toContain("LOCAL · no sandbox");
		expect(text).toContain("Continue here");
		if (cols === 60) expect(terminal.screen().find((row) => row.includes("Providers"))).toMatch(/^╭.*╮$/);
	}
	terminal.type("\r");
	await expect(answer).resolves.toBe("id4");
});
