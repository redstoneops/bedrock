import { describe, expect, it } from "vitest";
import { MissionApp, VirtualTerminal } from "../src/index.ts";

function setup() {
	const terminal = new VirtualTerminal(80, 22);
	const history: string[] = [];
	const submitted: string[] = [];
	const app = new MissionApp({
		terminal,
		tickMs: 0,
		history: ["previous prompt"],
		onHistory: (text) => history.push(text),
		onSubmit: (text) => submitted.push(text),
	});
	app.start();
	return { app, terminal, history, submitted };
}

describe("drafts interrupted by questions", () => {
	it("keeps the draft, cursor and history separate from an answer", async ({ onTestFinished }) => {
		const { app, terminal, history, submitted } = setup();
		onTestFinished(() => app.stop());
		app.editor.setText("Check the connection");
		terminal.type("\x1b[H");
		const reply = app.ask("Which port?");
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).not.toContain("Check the connection");
		terminal.type("\x1b[A");
		for (const key of "5432\r") terminal.type(key);
		await expect(reply).resolves.toBe("5432");
		expect(history).toEqual([]);
		expect(submitted).toEqual([]);
		terminal.type("!");
		expect(app.editor.getText()).toBe("!Check the connection");
		terminal.type("\r");
		expect(submitted).toEqual(["!Check the connection"]);
	});

	it("keeps expanded pastes intact after an aborted question", async ({ onTestFinished }) => {
		const { app, terminal, history } = setup();
		onTestFinished(() => app.stop());
		const lines = "long pasted task\n".repeat(24);
		terminal.type(`\x1b[200~${lines}\x1b[201~`);
		const controller = new AbortController();
		const reply = app.ask("Continue?", undefined, controller.signal);
		terminal.type("y");
		controller.abort();
		await expect(reply).resolves.toBeUndefined();
		expect(app.editor.getExpandedText()).toBe(lines);
		expect(history).toEqual([]);
	});
});

describe("commands applied to pasted drafts", () => {
	it.for(["goal", "cheering-goal", "btw", "skills add"])(
		"keeps a multi-line paste when Ctrl+P adds /%s",
		async (command, { onTestFinished }) => {
			const { app, terminal, history } = setup();
			onTestFinished(() => app.stop());
			const pasted = Array.from({ length: 25 }, (_, i) => `event ${i}`).join("\n");
			terminal.type(`\x1b[200~${pasted}\x1b[201~`);
			expect(app.editor.getText()).toContain("[paste #");
			terminal.type("\x10");
			for (const key of `${command}\r`) terminal.type(key);
			await Promise.resolve();
			expect(app.editor.getExpandedText()).toBe(`/${command} ${pasted}`);
			expect(history).toEqual([]);
			terminal.type("\r");
			expect(history).toEqual([`/${command} ${pasted}`]);
		},
	);
});

describe("editor navigation", () => {
	it("moves to the end of the current line while composing a draft", ({ onTestFinished }) => {
		const { app, terminal } = setup();
		onTestFinished(() => app.stop());
		app.editor.setText("Experiment");
		terminal.type("\x1b[H");
		terminal.type("\x1b[F");
		terminal.type("!");
		expect(app.editor.getText()).toBe("Experiment!");
	});

	it("uses End to follow the transcript first when scrolled back", ({ onTestFinished }) => {
		const { app, terminal } = setup();
		onTestFinished(() => app.stop());
		app.editor.setText("Experiment");
		terminal.type("\x1b[H");
		app.view.scroll = 9;
		terminal.type("\x1b[F");
		expect(app.view.scroll).toBe(0);
		expect(app.editor.getCursor().col).toBe(0);
	});
});

describe("independent side chat drafts", () => {
	it("routes drafts to their own target after switching focus repeatedly", async ({ onTestFinished }) => {
		const terminal = new VirtualTerminal(100, 28);
		const main: string[] = [];
		const side: string[] = [];
		const app = new MissionApp({
			terminal,
			tickMs: 0,
			onSubmit: (text) => main.push(text),
			onSideChat: (text) => side.push(text),
		});
		onTestFinished(() => app.stop());
		app.start();
		app.setBusy(true);
		app.editor.setText("Check cities");
		terminal.type("\x1b[H");
		terminal.type("\x0f");
		expect(app.editor.getText()).toBe("");
		app.editor.setText("Which cities?");
		terminal.type("\x0f");
		terminal.type("!");
		expect(app.editor.getText()).toBe("!Check cities");
		terminal.type("\x0f");
		expect(app.editor.getText()).toBe("Which cities?");
		const answer = app.ask("Which port?");
		terminal.type("\x0f");
		for (const key of "5432\r") terminal.type(key);
		await expect(answer).resolves.toBe("5432");
		terminal.type("\r");
		expect(side).toEqual(["Which cities?"]);
		expect(main).toEqual([]);
		terminal.type("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 150));
		terminal.type("\r");
		expect(main).toEqual(["!Check cities"]);
	});

	it("keeps each editor's paste markers when the split is closed", ({ onTestFinished }) => {
		const { app, terminal } = setup();
		onTestFinished(() => app.stop());
		const text = "text with multiple lines\n".repeat(15);
		terminal.type(`\x1b[200~${text}\x1b[201~`);
		terminal.type("\x0f");
		for (const key of "/sidechat close\r") terminal.type(key);
		expect(app.view.sideChat.open).toBe(false);
		expect(app.editor.getExpandedText()).toBe(text);
	});
});
