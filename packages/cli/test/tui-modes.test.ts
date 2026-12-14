import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { saveViewSettings, viewSettings } from "../src/settings.ts";
import { tuiModes } from "../src/tui-modes.ts";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
	const root = mkdtempSync(join(tmpdir(), "bedrock-modes-"));
	dirs.push(root);
	vi.stubEnv("BEDROCK_HOME", root);
	const app = new MissionApp({ terminal: new VirtualTerminal(100, 30), tickMs: 0 });
	const config = defaultConfig();
	app.view.model = "deepseek/deepseek-v4-pro";
	const actions = { submit: vi.fn(), stop: vi.fn(), effort: vi.fn() };
	const modes = tuiModes(app, config, builtinModels(), actions);
	return { root, app, modes, actions };
}
it("arms only one prompt, rejects invalid counts and can stop before or during work", () => {
	const { modes, actions, app } = setup();
	for (const args of ["0 goal", "-5 goal", "1.5 goal", "101 goal"]) modes.command("auto-improve", args);
	expect(actions.submit).not.toHaveBeenCalled();
	modes.command("auto-improve", "");
	modes.command("auto-improve", "stop");
	expect(modes.begin("plain")).toBeUndefined();
	modes.command("auto-improve", "3 fix tests");
	expect(actions.submit).toHaveBeenCalledWith("fix tests");
	expect(modes.begin("fix tests")?.total).toBe(3);
	expect(app.view.autoImprove?.round).toBe(1);
	modes.command("auto-improve", "stop");
	expect(actions.stop).toHaveBeenCalledOnce();
	modes.finish();
	expect(modes.begin("plain")).toBeUndefined();
	expect(app.view.autoImprove).toBeUndefined();
});
it("saves rounds, verbosity and effort independently", () => {
	const { app, modes, root, actions } = setup();
	saveViewSettings({ rounds: 7 });
	expect(app.view.verbose).toBe(true);
	modes.command("verbose", "off");
	modes.command("effort", "max");
	expect(actions.effort).toHaveBeenCalledWith("max");
	expect(viewSettings()).toMatchObject({ rounds: 7, verbose: false, effort: "max" });
	const config = loadConfig(root).config;
	expect(config.roles.roles.worker.effort).toBe("max");
	const later = tuiModes(app, config, builtinModels(), actions);
	expect(app.view.verbose).toBe(false);
	later.command("auto-improve", "");
	expect(later.begin("test")?.total).toBe(7);
});
