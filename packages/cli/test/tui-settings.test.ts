import { defaultConfig } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { afterEach, expect, it, vi } from "vitest";
import { showSettings } from "../src/tui-settings.ts";

const apps: MissionApp[] = [];
afterEach(() => {
	for (const app of apps.splice(0)) app.stop();
});

function setup(layout: "mission" | "chat" = "chat") {
	const terminal = new VirtualTerminal(100, 30);
	const commands = vi.fn();
	const submit = vi.fn();
	const save = vi.fn();
	const config = defaultConfig();
	const app: MissionApp = new MissionApp({
		layout,
		terminal,
		tickMs: 0,
		onSubmit: submit,
		onCommand: (name, args) => {
			if (name === "settings") return showSettings(app, { config, rounds: 20, setRounds: save });
			commands(name, args);
			return true;
		},
	});
	app.view.model = "example/test";
	app.view.effort = "high";
	app.view.verbose = true;
	app.start();
	apps.push(app);
	const screen = () => {
		app.tui.renderNow(true);
		return terminal.screen().join("\n");
	};
	const down = (count: number) => {
		for (let i = 0; i < count; i++) terminal.type("\x1b[B");
	};
	return { app, screen, terminal, down, commands, submit, save, config };
}

it.each(["chat", "mission"] as const)(
	"shows current %s settings without starting a prompt or losing the draft",
	async (layout) => {
		const { app, screen, terminal, commands, submit, save } = setup(layout);
		app.editor.setText("keep my draft");
		app.runCommand("settings");
		const text = screen();
		expect(text).toContain("SETTINGS");
		expect(text).toContain(layout === "chat" ? "QUICK" : "MISSION");
		expect(text).toMatch(/Auto-improve +20 +User/);
		expect(text).toMatch(/Model +example\/test/);
		expect(text).toMatch(/Effort +high/);
		expect(text).toMatch(/Verbose +On/);
		expect(text.includes("Relentless")).toBe(layout === "mission");
		terminal.type("\r");
		terminal.type("8");
		terminal.type("\x1b");
		terminal.type("\x1b");
		await Promise.resolve();
		expect(app.view.pickerOpen).toBe(false);
		expect(save).not.toHaveBeenCalled();
		expect(commands).not.toHaveBeenCalled();
		expect(submit).not.toHaveBeenCalled();
		expect(app.editor.getText()).toBe("keep my draft");
	},
);

it.each([1, 37, 100])("only commits a valid round count (%i) on Enter", async (value) => {
	const { app, terminal, screen, save } = setup();
	for (const key of "/settings\r") terminal.type(key);
	terminal.type("\r");
	for (const key of "101\r") terminal.type(key);
	expect(screen()).toContain("Enter a number from 1 to 100");
	terminal.type("\x0b");
	terminal.type("0");
	terminal.type("\r");
	expect(screen()).toContain("Enter a number from 1 to 100");
	terminal.type("\x15");
	for (const key of String(value)) terminal.type(key);
	expect(save).not.toHaveBeenCalled();
	terminal.type("\r");
	await Promise.resolve();
	expect(save).toHaveBeenCalledExactlyOnceWith(value);
	expect(app.view.pickerOpen).toBe(false);
	expect(screen()).toContain("Saved /auto-improve");
});

it("keeps errors on screen instead of claiming that a failed write succeeded", async () => {
	const { app, terminal, save, screen } = setup();
	save.mockImplementation(() => {
		throw new Error("storage full");
	});
	app.runCommand("settings");
	terminal.type("\x1b[C");
	terminal.type("\r");
	await Promise.resolve();
	expect(save).toHaveBeenCalledWith(21);
	expect(screen()).toContain("storage full");
	expect(screen()).not.toContain("Saved /auto-improve");
});

it.each(["model", "effort", "verbose"])("delegates /%s to the normal command handler", async (command) => {
	const { app, terminal, down, commands } = setup();
	app.runCommand("settings");
	down(["model", "effort", "verbose"].indexOf(command) + 1);
	terminal.type("\r");
	await Promise.resolve();
	expect(commands).toHaveBeenCalledExactlyOnceWith(command, "");
});

it("shows local access and cannot enable network restrictions without OS isolation", async () => {
	const { app, terminal, down, screen, commands } = setup();
	app.runCommand("settings");
	down(5);
	expect(screen()).toMatch(/Shell network +Unrestricted/);
	terminal.type("\r");
	terminal.type("\x1b[C");
	expect(commands).not.toHaveBeenCalled();
	terminal.type("\x1b[A");
	terminal.type("\x1b[C");
	expect(screen()).toContain("‹ On ›");
	expect(commands).not.toHaveBeenCalled();
	terminal.type("\r");
	await Promise.resolve();
	expect(commands).toHaveBeenCalledExactlyOnceWith("sandbox", "on");
});

it("uses the runtime network setting and submits an explicit access choice after a resize", async () => {
	const { app, terminal, down, config, save, commands, screen } = setup();
	config.permissions = "standard";
	config.network = "none";
	const sandbox = new Sandbox({
		workspace: process.cwd(),
		preset: "standard",
		autonomous: false,
		containerImage: "test-only",
		network: "all",
	});
	showSettings(app, { rounds: 42, setRounds: save, config, sandbox });
	down(5);
	expect(screen()).toMatch(/Shell network +On/);
	terminal.resize(60, 18);
	terminal.type("\x1b[D");
	expect(screen()).toContain("‹ Ask ›");
	expect(commands).not.toHaveBeenCalled();
	terminal.type("\r");
	await Promise.resolve();
	expect(commands).toHaveBeenCalledExactlyOnceWith("network", "off");
});

it("filters, recovers from an empty search and leaves the editor alone", async () => {
	const { app, terminal, screen, commands, submit } = setup();
	app.editor.setText("continue this");
	app.runCommand("settings");
	for (const key of "zzz\r") terminal.type(key);
	expect(screen()).toContain("No matching settings");
	terminal.type("\x0b");
	for (const key of "verb") terminal.type(key);
	expect(screen()).toContain("› Verbose");
	terminal.type("\r");
	await Promise.resolve();
	expect(commands).toHaveBeenCalledExactlyOnceWith("verbose", "");
	expect(submit).not.toHaveBeenCalled();
	expect(app.editor.getText()).toBe("continue this");
});

it.each(["mission", "chat"] as const)(
	"prefixes a pasted %s draft with /auto-improve without starting a job",
	async (layout) => {
		const { app, terminal, commands, submit } = setup(layout);
		const paste = "Review and improve this function\n".repeat(24);
		terminal.type(`\x1b[200~${paste}\x1b[201~`);
		terminal.type("\x10");
		for (const key of "auto-improve\r") terminal.type(key);
		await Promise.resolve();
		expect(app.editor.getExpandedText()).toBe(`/auto-improve ${paste}`);
		expect(commands).not.toHaveBeenCalled();
		expect(submit).not.toHaveBeenCalled();
	},
);
