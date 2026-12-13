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
