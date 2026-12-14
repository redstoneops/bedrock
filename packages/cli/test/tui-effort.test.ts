import { defaultConfig } from "@bedrock/protocol";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, expect, it, vi } from "vitest";
import { effortCommand, isEffort } from "../src/tui-effort.ts";

const models = builtinModels();
const apps: MissionApp[] = [];
afterEach(() => {
	for (const app of apps.splice(0)) app.stop();
});

function setup(model = "deepseek/deepseek-v4-pro") {
	const config = defaultConfig();
	config.roles.roles.worker = { model, effort: "high", fallback: ["example/other"], pinned: true };
	const terminal = new VirtualTerminal(100, 26);
	const save = vi.fn();
	const app: MissionApp = new MissionApp({
		layout: "chat",
		terminal,
		tickMs: 0,
		onCommand: (name, args) => name === "effort" && effortCommand(app, config, args, save, models),
	});
	apps.push(app);
	app.start();
	const command = (args: string) => effortCommand(app, config, args, save, models);
	const type = (line: string) => {
		for (const key of line) terminal.type(key);
		terminal.type("\r");
	};
	const screen = () => {
		app.tui.renderNow(true);
		return terminal.screen().join("\n");
	};
	return { app, config, terminal, save, type, screen, command };
}

it("offers only supported levels in the terminal picker and applies the selected worker effort", async () => {
	const { app, config, save, type, screen } = setup();
	const advisor = config.roles.roles.advisor.effort;
	type("/effort");
	const shown = screen();
	expect(shown).toContain("Worker effort");
	expect(shown).toContain("★ high");
	expect(shown).toContain("max");
	expect(shown).not.toContain("xhigh");
	type("max");
	await vi.waitFor(() => expect(save).toHaveBeenCalledWith("max"));
	expect(save).toHaveBeenCalledTimes(1);
	expect(config.roles.roles.worker).toEqual({
		model: "deepseek/deepseek-v4-pro",
		effort: "max",
		fallback: ["example/other"],
		pinned: true,
	});
	expect(config.roles.roles.advisor.effort).toBe(advisor);
	expect(app.view).toMatchObject({ effort: "max" });
});

it("leaves settings unchanged when a picker is cancelled or persistence fails", async () => {
	const { app, config, terminal, command, save } = setup();
	command("");
	terminal.type("\x1b");
	await vi.waitFor(() => expect(app.view.pickerOpen).toBe(false));
	expect(save).not.toHaveBeenCalled();
	save.mockImplementation(() => {
		throw new Error("no space");
	});
	command("off");
	expect(config.roles.roles.worker.effort).toBe("high");
	expect(app.view.conversation.at(-1)?.text).toContain("no space");
});

it("uses the resolved model over the configured fallback and validates typed levels", () => {
	const { app, command, save, config } = setup();
	app.view.model = "openai/gpt-5.5";
	command("max");
	command("minimal");
	expect(save).not.toHaveBeenCalled();
	expect(app.view.conversation.at(-1)?.text).toContain("xhigh");
	expect(command(" XHIGH ")).toBe(true);
	expect(config.roles.roles.worker.effort).toBe("xhigh");
	expect(save).toHaveBeenCalledExactlyOnceWith("xhigh");
	app.view.model = "openai/gpt-4o";
	command("high");
	command("status");
	expect(app.view.conversation.at(-1)?.text).toContain("supported: off");
	expect(save).toHaveBeenCalledTimes(1);
	command("off");
	expect(config.roles.roles.worker.effort).toBe("off");
});

it("does not change an active turn or guess the capabilities of an unknown model", () => {
	const { app, command, save } = setup();
	app.setBusy(true);
	command("off");
	command("");
	expect(app.view.pickerOpen).toBe(false);
	command("status");
	expect(app.view.conversation.at(-1)?.text).toContain("high");
	app.setBusy(false);
	app.view.model = "unknown/unknown";
	command("high");
	expect(app.view.conversation.at(-1)?.text).toContain("/model");
	expect(save).not.toHaveBeenCalled();
});

it("uses a runtime provider catalogue and rejects a stale choice after a model switch", async () => {
	const dynamic = createModels();
	dynamic.setProvider(fauxProvider({ provider: "offline", models: [{ id: "math", reasoning: true }] }).provider);
	const { app, config, save, type } = setup("offline/math");
	effortCommand(app, config, "minimal", save, dynamic);
	expect(save).toHaveBeenCalledExactlyOnceWith("minimal");
	effortCommand(app, config, "", save, dynamic);
	app.view.model = "openai/gpt-4o";
	type("medium");
	await vi.waitFor(() => expect(app.view.conversation.at(-1)?.text).toContain("Reopen /effort"));
	expect(save).toHaveBeenCalledTimes(1);
	expect(config.roles.roles.worker.effort).toBe("minimal");
});

it("accepts only canonical persisted effort names", () => {
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) expect(isEffort(level)).toBe(true);
	for (const invalid of ["", "HIGH", "constructor", "toString", null, 1, {}]) expect(isEffort(invalid)).toBe(false);
});
