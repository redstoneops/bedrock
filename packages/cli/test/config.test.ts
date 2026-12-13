import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROLES } from "@bedrock/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyGlobalModel, applyOverrides, loadConfig } from "../src/config.ts";
import { savedModel, saveModel } from "../src/settings.ts";

const dirs: string[] = [];
function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-cli-"));
	dirs.push(dir);
	return dir;
}
beforeEach(() => {
	vi.stubEnv("BEDROCK_HOME", temp());
});
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig", () => {
	it("returns defaults when no config exists", () => {
		const loaded = loadConfig(temp());
		expect(loaded.sources).toEqual(["defaults"]);
		expect(loaded.config.loop.gateFirst).toBe(true);
		expect(loaded.config.roles.roles.verifier.requireDifferentFamily).toBe(true);
	});

	it("merges a project config over defaults", () => {
		const dir = temp();
		mkdirSync(join(dir, ".bedrock"));
		writeFileSync(
			join(dir, ".bedrock", "config.yml"),
			[
				"roles:",
				"  default: openai/gpt-5.5",
				"  roles:",
				"    worker: { model: openai/gpt-5.5, effort: high }",
				"loop: { maxParallelWorkers: 2 }",
				"budget: { usd: 3 }",
				"permissions: strict",
				"isolation: container",
			].join("\n"),
		);
		const loaded = loadConfig(dir);
		expect(loaded.sources.some((source) => source.endsWith("config.yml"))).toBe(true);
		expect(loaded.config.roles.default).toBe("openai/gpt-5.5");
		expect(loaded.config.roles.roles.worker.model).toBe("openai/gpt-5.5");
		expect(loaded.config.roles.roles.verifier.requireDifferentFamily).toBe(true);
		expect(loaded.config.loop.maxParallelWorkers).toBe(2);
		expect(loaded.config.budget.usd).toBe(3);
		expect(loaded.config.permissions).toBe("strict");
		expect(loaded.config.isolation).toBe("container");
		expect(loaded.config.stateDir).toBe(join(dir, ".bedrock"));
	});

	it("warns about unknown keys and bad YAML instead of failing", () => {
		const dir = temp();
		mkdirSync(join(dir, ".bedrock"));
		writeFileSync(join(dir, ".bedrock", "config.yml"), "loopd: {}\npermissions: [not, a, string]\n");
		const loaded = loadConfig(dir);
		expect(loaded.warnings.join("\n")).toContain('unknown config key "loopd"');
		expect(loaded.config.permissions).toBe("standard");
	});
	it("applies saved global /model preference to every role across future sessions", () => {
		saveModel("openai/gpt-5.4");
		expect(savedModel()).toBe("openai/gpt-5.4");
		const loaded = loadConfig(temp());
		expect(loaded.config.roles.default).toBe("openai/gpt-5.4");
		for (const role of ROLES) {
			expect(loaded.config.roles.roles[role].model).toBe("openai/gpt-5.4");
		}
	});
});

describe("applyOverrides", () => {
	it("maps flags onto config without mutating the input", () => {
		const base = loadConfig(temp()).config;
		const next = applyOverrides(base, { model: "openai/gpt-5.5", maxUsd: 1, parallel: 2, permissions: "yolo" });
		expect(next.roles.default).toBe("openai/gpt-5.5");
		for (const role of ROLES) expect(next.roles.roles[role].model).toBe("openai/gpt-5.5");
		expect(next.budget.usd).toBe(1);
		expect(next.loop.maxParallelWorkers).toBe(2);
		expect(next.budget.maxParallelWorkers).toBe(2);
		expect(next.permissions).toBe("yolo");
		expect(base.roles.roles.worker.model).toBeUndefined();
	});

	it("targets another role when asked", () => {
		const base = loadConfig(temp()).config;
		const next = applyOverrides(base, { model: "google/gemini-3.8-flash", role: "red_team" });
		expect(next.roles.roles.red_team.model).toBe("google/gemini-3.8-flash");
		expect(next.roles.roles.red_team.pinned).toBe(true);
		expect(next.roles.roles.worker.pinned).toBeUndefined();
		expect(next.roles.roles.worker.model).toBeUndefined();
	});

	it("applyGlobalModel preserves per-role effort and fallbacks while overriding every model", () => {
		const base = loadConfig(temp()).config;
		const updated = applyGlobalModel(base.roles, "anthropic/claude-opus-4-6");
		expect(updated.default).toBe("anthropic/claude-opus-4-6");
		expect(updated.roles.verifier.requireDifferentFamily).toBe(true);
		expect(updated.roles.smol.effort).toBe("low");
		for (const role of ROLES)
			expect(updated.roles[role]).toMatchObject({ model: "anthropic/claude-opus-4-6", pinned: true });
	});
});
