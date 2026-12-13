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

describe("worker questions while browsing commands", () => {
	it("waits for a choice without dropping a worker question or treating command keys as replies", async ({
		onTestFinished,
	}) => {
		const { app, terminal, submitted, history } = setup();
		onTestFinished(() => app.stop());
		app.editor.setText("Keep the draft");
		terminal.type("\x10");
		const reply = app.ask("Which port?", ["5432", "3306"]);
		for (const key of "goal") terminal.type(key);
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("Question waiting");
		expect(app.view.question).toBeUndefined();
		terminal.type("\r");
		await Promise.resolve();
		expect(app.editor.getText()).toBe("/goal Keep the draft");
		expect(app.view.question).toContain("Which port?");
		terminal.type("\r");
		await expect(reply).resolves.toBe("5432");
		expect(submitted).toEqual([]);
		expect(history).toEqual([]);
	});

	it("skips cancelled questions and presents queued workers in order", async ({ onTestFinished }) => {
		const { app, terminal } = setup();
		onTestFinished(() => app.stop());
		terminal.type("\x10");
		const controller = new AbortController();
		const skipped = app.ask("Skipped", undefined, controller.signal);
		const first = app.ask("Port number?");
		const second = app.ask("Region?", ["North", "South"]);
		controller.abort();
		await expect(skipped).resolves.toBeUndefined();
		terminal.type("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(app.view.question).toBe("Port number?");
		for (const key of "5432\r") terminal.type(key);
		await expect(first).resolves.toBe("5432");
		expect(app.view.question).toContain("Region?");
		terminal.type("\r");
		await expect(second).resolves.toBe("North");
	});

	it("releases waiting workers when the app stops", async () => {
		const { app, terminal } = setup();
		terminal.type("\x10");
		const replies = [app.ask("First"), app.ask("Second")];
		app.stop();
		await expect(Promise.all(replies)).resolves.toEqual([undefined, undefined]);
		expect(app.view.question).toBeUndefined();
		expect(app.view.pickerOpen).toBe(false);
	});
});

describe("searching previous prompts", () => {
	it("inserts a multiline match for editing, without sending or storing the query", async ({ onTestFinished }) => {
		const terminal = new VirtualTerminal(78, 26);
		const prior = "Inspect account logic\nUse UTC";
		const submitted: string[] = [];
		const history: string[] = [];
		const app = new MissionApp({
			terminal,
			tickMs: 0,
			history: [prior, prior, "Check invoices"],
			onSubmit: (text) => submitted.push(text),
			onHistory: (text) => history.push(text),
		});
		onTestFinished(() => app.stop());
		app.start();
		terminal.type("\x12");
		for (const key of "utc account") terminal.type(key);
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("1 match");
		terminal.type("\r");
		await Promise.resolve();
		expect(submitted).toEqual([]);
		expect(history).toEqual([]);
		expect(app.editor.getExpandedText()).toBe(prior);
		terminal.type("!");
		terminal.type("\r");
		expect(submitted).toEqual([`${prior}!`]);
	});

	it("keeps a draft on cancel and finds prompts from this session", async ({ onTestFinished }) => {
		const { app, terminal, history } = setup();
		onTestFinished(() => app.stop());
		for (const key of "Find project state\r") terminal.type(key);
		const draft = "Please keep this text";
		app.editor.setText(draft);
		terminal.type("\x12");
		terminal.type("\x1b");
		await new Promise((r) => setTimeout(r, 150));
		expect(app.editor.getText()).toBe(draft);
		expect(app.view.interrupted).toBe(false);
		app.editor.setText("");
		for (const key of "/history state\r") terminal.type(key);
		terminal.type("\r");
		await Promise.resolve();
		expect(app.editor.getText()).toBe("Find project state");
		expect(history).toEqual(["Find project state"]);
	});

	it("keeps login and answer inputs out of the history picker", async ({ onTestFinished }) => {
		const { app, terminal } = setup();
		onTestFinished(() => app.stop());
		for (const key of "/login provider fake-private-value\r") terminal.type(key);
		const reply = app.ask("Which machine?");
		terminal.type("\x12");
		expect(app.view.pickerOpen).toBe(false);
		for (const key of "only-in-the-answer\r") terminal.type(key);
		await expect(reply).resolves.toBe("only-in-the-answer");
		terminal.type("\x12");
		app.tui.renderNow(true);
		const screen = terminal.screen().join("\n");
		expect(screen).toContain("previous prompt");
		expect(screen).not.toMatch(/fake-private-value|only-in-the-answer/);
	});

	it("can retrieve prompts beyond the 100-entry arrow history", async ({ onTestFinished }) => {
		const terminal = new VirtualTerminal(84, 26);
		const first = "Locate the old invoice prompt";
		const app = new MissionApp({
			terminal,
			tickMs: 0,
			history: [first, ...Array.from({ length: 150 }, (_, i) => `unrelated ${i}`)],
		});
		onTestFinished(() => app.stop());
		app.start();
		for (const key of "/history invoice\r") terminal.type(key);
		terminal.type("\r");
		await Promise.resolve();
		expect(app.editor.getText()).toBe(first);
	});

	it("limits the searchable window and skips past sign-in arguments and queries", ({ onTestFinished }) => {
		const terminal = new VirtualTerminal(84, 26);
		const history = [
			"stale record",
			...Array.from({ length: 997 }, (_, i) => `regular prompt ${i}`),
			"/LOGIN stale provider",
			"/history stale",
			`stale${"x".repeat(20_000)}`,
		];
		const app = new MissionApp({ terminal, tickMs: 0, history });
		onTestFinished(() => app.stop());
		app.start();
		for (const key of "/history stale\r") terminal.type(key);
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("0 matches");
	});
});
