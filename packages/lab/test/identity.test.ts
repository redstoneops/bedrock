import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { checkpointIdentity, createMissionRunner, type RunSuiteOptions } from "../src/index.ts";

function plan() {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-binding-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const fixture = join(root, "case");
	mkdirSync(fixture);
	writeFileSync(join(fixture, "test.cjs"), "visible");
	writeFileSync(join(fixture, "holdout.js"), "independent");
	const options: RunSuiteOptions = {
		suite: {
			name: "sample",
			description: "v1",
			tasks: [{ id: "a", goal: "update", gate: ["node test.cjs"], holdout: ["node holdout.js"], fixture }],
		},
		config: defaultConfig(),
		runner: async () => {
			throw new Error("unexpected trial");
		},
	};
	return { root, fixture, options };
}

describe("checkpoint bindings", () => {
	it("survives relocation and excludes root Git history, state paths and provider secrets", () => {
		const { root, fixture, options } = plan();
		const runner = (key: string) =>
			createMissionRunner({
				makeAi: () => {
					throw new Error("unexpected AI");
				},
				features: { web: { braveKey: key, search: true } },
			});
		options.runner = runner("one");
		const identity = checkpointIdentity(options, "private-runner");
		const copy = join(root, "copy");
		cpSync(fixture, copy, { recursive: true });
		mkdirSync(join(copy, ".git"));
		writeFileSync(join(copy, ".git", "config"), "ignored");
		options.suite.tasks[0].fixture = copy;
		options.config.stateDir = join(root, ".bedrock");
		options.runner = runner("two");
		expect(checkpointIdentity(options, "private-runner")).toEqual(identity);
		for (const value of Object.values(identity)) expect(value).toMatch(/^[a-f0-9]{64}$/);
	});
	it.each(["test.cjs", "holdout.js", "ignored.data"])("includes staged bytes of %s", (name) => {
		const { fixture, options } = plan();
		writeFileSync(join(fixture, ".gitignore"), "ignored.data");
		const initial = checkpointIdentity(options, "one");
		writeFileSync(join(fixture, name), "other bytes");
		expect(checkpointIdentity(options, "one").suite).not.toBe(initial.suite);
	});
	it("rejects links to dependencies outside the fixture", () => {
		const { root, fixture, options } = plan();
		writeFileSync(join(root, "elsewhere"), "outside");
		symlinkSync(join(root, "elsewhere"), join(fixture, "source"));
		expect(() => checkpointIdentity(options, "one")).toThrow("stay inside");
	});
	it("distinguishes task contracts, promotion status, settings and code", () => {
		const { options } = plan();
		const key = () => checkpointIdentity(options, "v1");
		const initial = key();
		options.suite.holdoutTasks = ["a"];
		expect(key().suite).not.toBe(initial.suite);
		options.suite.holdoutTasks = [];
		options.suite.tasks[0].goal = "different goal";
		expect(key().suite).not.toBe(initial.suite);
		options.attempts = 2;
		expect(key().settings).not.toBe(initial.settings);
		options.attempts = 1;
		options.config.budget.usd = 3;
		expect(key().settings).not.toBe(initial.settings);
		expect(checkpointIdentity(options, "v2").runner).not.toBe(initial.runner);
		options.runner = async () => {
			throw new Error("different executor");
		};
		expect(key().runner).not.toBe(initial.runner);
		expect(() => checkpointIdentity(options, " ")).toThrow("runnerId");
	});
	it("binds captured mission options even when the factory function has the same source", () => {
		const { options } = plan();
		const makeAi = () => {
			throw new Error("unexpected AI");
		};
		const key = (maxAttempts: number, pinnedModel: boolean) =>
			checkpointIdentity(
				{ ...options, runner: createMissionRunner({ makeAi, maxAttempts, features: { pinnedModel } }) },
				"v1",
			).runner;
		expect(key(1, true)).not.toBe(key(2, true));
		expect(key(1, true)).not.toBe(key(1, false));
	});
});
