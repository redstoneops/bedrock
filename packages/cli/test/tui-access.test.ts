import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyOverrides, loadConfig } from "../src/config.ts";
import { createRuntime } from "../src/runtime.ts";
import { sandboxPreferencePath, saveSandbox } from "../src/settings.ts";
import { accessCommand, displayAccess } from "../src/tui-access.ts";

let home: string;
let project: string;
const local = { permissions: "yolo", network: "all" };
const protectedMode = { permissions: "standard", network: "none" };

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bedrock-access-"));
	project = join(home, "project");
	mkdirSync(project);
	vi.stubEnv("BEDROCK_HOME", join(home, "settings"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

it("uses local access by default, with explicit flags applying only to the current run", () => {
	const base = loadConfig(project).config;
	expect(base).toMatchObject(local);
	expect(applyOverrides(base, { sandbox: true })).toMatchObject(protectedMode);
	expect(applyOverrides(base, { network: "none" })).toMatchObject(protectedMode);
	expect(applyOverrides(base, { permissions: "standard" })).toMatchObject(protectedMode);
	expect(applyOverrides(base, { sandbox: true, permissions: "strict", network: "all" })).toMatchObject({
		permissions: "strict",
		network: "all",
	});
	expect(() => applyOverrides(base, { sandbox: true, permissions: "yolo" })).toThrow("Conflicting");
	expect(() => applyOverrides(base, { permissions: "typo" })).toThrow("--permissions");
	expect(loadConfig(project).config).toMatchObject(local);
	saveSandbox(project, true);
	expect(applyOverrides(loadConfig(project).config, { sandbox: false })).toMatchObject(local);
	expect(loadConfig(project).config).toMatchObject(protectedMode);
});

it("keeps access separate by real project path and defaults to protection if the preference breaks", () => {
	const alias = join(home, "alias");
	symlinkSync(project, alias, "dir");
	saveSandbox(alias, true);
	const preference = sandboxPreferencePath(project);
	expect(statSync(preference).mode & 0o777).toBe(0o600);
	expect(loadConfig(project).config).toMatchObject(protectedMode);
	expect(loadConfig(home).config).toMatchObject(local);
	writeFileSync(preference, '{"sandbox": "bad"}');
	expect(loadConfig(project).warnings.join(" ")).toContain("using protected mode");
	expect(loadConfig(project).config).toMatchObject(protectedMode);
});

it("does not allow project YAML to switch a protected user policy to local access", () => {
	mkdirSync(join(home, "settings"));
	writeFileSync(join(home, "settings", "config.yml"), "sandbox: true\n");
	mkdirSync(join(project, ".bedrock"));
	writeFileSync(join(project, ".bedrock", "config.yml"), "permissions: yolo\n");
	expect(loadConfig(project).config).toMatchObject(protectedMode);
	saveSandbox(project, false);
	expect(loadConfig(project).config).toMatchObject(local);
});

it.each(["mission", "chat"] as const)(
	"changes access only between turns, including approval state and help (%s)",
	(layout) => {
		const terminal = new VirtualTerminal(90, 24);
		const config = loadConfig(project).config;
		const app: MissionApp = new MissionApp({
			layout,
			terminal,
			tickMs: 0,
			onCommand: (command, args) => accessCommand(app, config, project, command, args),
		});
		app.setAllowAll(true);
		displayAccess(app, config);
		app.start();
		const screen = () => {
			app.tui.renderNow(true);
			return terminal.screen().join("\n");
		};
		const send = (line: string) => {
			for (const key of line) terminal.type(key);
			terminal.type("\r");
		};
		try {
			expect(screen()).toContain("LOCAL · no sandbox");
			send("/sandbox status");
			expect(screen()).toContain("approvals: automatic");
			send("/network off");
			expect(config.network).toBe("all");
			app.setBusy(true);
			send("/sandbox on");
			expect(existsSync(sandboxPreferencePath(project))).toBe(false);
			app.setBusy(false);
			send("/sandbox");
			expect(app.allowAll).toBe(false);
			expect(config).toMatchObject(protectedMode);
			expect(loadConfig(project).config).toMatchObject(protectedMode);
			expect(screen()).not.toContain("Saved for this project · LOCAL");
			send("/sandbox off");
			expect(app.allowAll).toBe(true);
			expect(loadConfig(project).config).toMatchObject(local);
			send("/help sandbox");
			expect(screen()).toContain("/sandbox [on|off|status]");
		} finally {
			app.stop();
		}
	},
);

it("does not auto-grant an approval requested by a protected CLI worker, including autonomous runs", () => {
	const config = applyOverrides(loadConfig(project).config, { sandbox: true, isolation: "container" });
	config.containerImage = "placeholder";
	const runtime = createRuntime({ config, workspace: project, autonomous: true });
	try {
		expect(runtime.sandbox.wrap("echo hello").backend).toBe("container");
		expect(runtime.sandbox.check({ tool: "bash", command: "rm -rf build" }).effect).toBe("ask");
	} finally {
		runtime.close();
	}
});
