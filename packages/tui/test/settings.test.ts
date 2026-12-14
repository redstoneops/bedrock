import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { MissionApp, type SettingRow, SettingsPanel, VirtualTerminal } from "../src/index.ts";

const rows: SettingRow[] = [
	{
		id: "rounds",
		label: "Auto-improve",
		scope: "User",
		value: "20",
		hint: "Rounds 1–100",
		range: { min: 1, max: 100 },
	},
	{
		id: "model",
		label: "Model",
		scope: "User",
		value: "\x1b[31mprovider/模型\x1b[0m\nexample",
		hint: "Choose a model",
	},
	{
		id: "sandbox",
		label: "Sandbox",
		scope: "Project",
		value: "On",
		choices: ["Off", "On"],
		hint: "Set project access",
	},
];

it("fits narrow and wide panels, sanitizes values and keeps the active row visible across resizes", () => {
	let height = 14;
	const panel = new SettingsPanel(
		rows,
		"mission",
		() => height,
		() => undefined,
		vi.fn(),
	);
	const content = panel.render(80).map(stripVTControlCharacters);
	expect(content.join("\n")).toContain("provider/模型 example");
	expect(content.every((line) => !line.includes("\n"))).toBe(true);
	panel.handleInput("\x1b[A");
	for (const width of [100, 60, 44, 32, 21, 12]) {
		height = width >= 60 ? 14 : 5;
		const screen = panel.render(width);
		expect(screen.length).toBeLessThanOrEqual(height);
		expect(screen.every((line) => visibleWidth(line) === width)).toBe(true);
		expect(screen.map(stripVTControlCharacters).join("\n")).toContain(width >= 32 ? "› Sandbox" : "›");
	}
});

it("discards unconfirmed access edits and keeps the caller's values intact", () => {
	const done = vi.fn();
	const panel = new SettingsPanel(
		rows,
		"chat",
		() => 16,
		() => undefined,
		done,
	);
	for (const key of ["\x1b[A", "\r", "\x1b[C", "\x1b"]) panel.handleInput(key);
	expect(done).not.toHaveBeenCalled();
	expect(rows[2].value).toBe("On");
	expect(panel.render(60).map(stripVTControlCharacters).join("\n")).toMatch(/Sandbox +On/);
	panel.handleInput("\x1b");
	expect(done).toHaveBeenCalledExactlyOnceWith();
});

it("queues a question behind settings and isolates the two-press modal cancellation", async ({ onTestFinished }) => {
	const terminal = new VirtualTerminal(80, 24);
	const quit = vi.fn();
	const app = new MissionApp({ terminal, tickMs: 0, onQuit: quit });
	app.start();
	onTestFinished(() => app.stop());
	app.editor.setText("original");
	const choice = app.chooseSetting(rows);
	const question = app.ask("Proceed?");
	terminal.type("\x03");
	app.tui.renderNow(true);
	expect(terminal.screen().join("\n")).toContain("Press Ctrl+C again to cancel");
	terminal.type("\x03");
	await expect(choice).resolves.toBeUndefined();
	await Promise.resolve();
	for (const key of "yes\r") terminal.type(key);
	await expect(question).resolves.toBe("yes");
	expect(quit).not.toHaveBeenCalled();
	expect(app.editor.getText()).toBe("original");
});
