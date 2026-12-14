import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { savedModel, saveModel } from "../src/settings.ts";
import {
	addSkill,
	listAllSkills,
	listSkills,
	localSkillsDirectory,
	resolveInstallDirectory,
	skillContext,
	skillsDirectory,
} from "../src/user-skills.ts";

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
	const root = mkdtempSync(join(tmpdir(), "bedrock-user-state-"));
	roots.push(root);
	vi.stubEnv("BEDROCK_HOME", join(root, "user"));
	return root;
}

it("installs one skill document, persists it, and only injects explicitly selected skills", () => {
	const root = fixture();
	const source = join(root, "review guide");
	mkdirSync(source);
	const md = "---\nname: review-tests\ndescription: Review test coverage\n---\nLook for missing cases.\n";
	writeFileSync(join(source, "SKILL.md"), md);
	writeFileSync(join(source, "script.sh"), "not part of the skill store");
	const skill = addSkill("review guide", root);
	expect(skill.path).toBe(join(skillsDirectory(), "review-tests", "SKILL.md"));
	expect(readFileSync(skill.path, "utf8")).toBe(md);
	expect(listSkills()).toEqual([{ name: "review-tests", description: "Review test coverage", valid: true }]);
	expect(skillContext([])).toBe("");
	expect(skillContext(["review-tests"])).toContain("Look for missing cases.");
	expect(() => addSkill("review guide", root)).toThrow("already installed");
	expect(() => readFileSync(join(skillsDirectory(), "review-tests", "script.sh"))).toThrow("ENOENT");
});

it("rejects traversal, oversize documents and symlink aliases for installed skills", () => {
	const root = fixture();
	writeFileSync(join(root, "big.md"), "x".repeat(25 * 1024));
	expect(() => addSkill("big.md", root)).toThrow("24 KiB");
	expect(() => skillContext(["../secret"])).toThrow("kebab-case");
	if (process.platform !== "win32") {
		mkdirSync(skillsDirectory(), { recursive: true });
		symlinkSync(root, join(skillsDirectory(), "linked"));
		expect(() => skillContext(["linked"])).toThrow("invalid skill directory");
	}
});

it("persists the selected worker model without overriding a project pin on next launch", () => {
	const root = fixture();
	saveModel("deepseek/deepseek-flash");
	expect(savedModel()).toBe("deepseek/deepseek-flash");
	expect(loadConfig(root).config.roles.roles.worker?.model).toBe("deepseek/deepseek-flash");
	mkdirSync(join(root, ".bedrock"));
	writeFileSync(join(root, ".bedrock", "config.yml"), "roles:\n  roles:\n    worker: { model: openai/gpt-5.5 }\n");
	expect(loadConfig(root).config.roles.roles.worker?.model).toBe("openai/gpt-5.5");
	saveModel();
	expect(savedModel()).toBeUndefined();
});

it("keeps prompt history across sessions, collapsing repeats", async () => {
	const root = fixture();
	const { appendHistory, loadHistory, historyPath } = await import("../src/history.ts");
	appendHistory("fix the parser");
	appendHistory("fix the parser");
	appendHistory("/model");
	expect(loadHistory()).toEqual(["fix the parser", "/model"]);
	expect(historyPath().startsWith(root)).toBe(true);
});

it("prefers project-local .agents/skills over global user skills when present", () => {
	const root = fixture();
	const project = join(root, "repo");
	mkdirSync(join(project, ".agents", "skills", "math-proof"), { recursive: true });
	writeFileSync(
		join(project, ".agents", "skills", "math-proof", "SKILL.md"),
		"---\nname: math-proof\ndescription: Local project proof tactics\n---\nUse compute before proving.\n",
	);
	expect(resolveInstallDirectory(project)).toBe(localSkillsDirectory(project));
	const listed = listAllSkills(project);
	expect(listed.filter((skill) => skill.source === "project")).toEqual([
		expect.objectContaining({ name: "math-proof", source: "project", valid: true }),
	]);
	expect(skillContext(["math-proof"], undefined, project)).toContain("Use compute before proving.");
});

it("ships selectable workflows without installing anything in a clean workspace", () => {
	const project = fixture();
	const names = ["debug-regression", "pr-review", "repo-map", "test-first"];
	const skills = listAllSkills(project);
	expect(skills.map((s) => s.name)).toEqual(names);
	for (const skill of skills) {
		expect(skill).toMatchObject({ valid: true, source: "builtin" });
		expect(skill.description).toBeTruthy();
		const context = skillContext([skill.name], undefined, project);
		expect(context).toContain(`### Skill: ${skill.name}`);
		expect(context).toContain("1. ");
	}
	expect(() => skillContext(names, undefined, project)).toThrow("at most three");
});

it("resolves the same skill name in project, Bedrock, user and built-in order", () => {
	const project = fixture();
	const name = "repo-map";
	const context = () => skillContext([name], undefined, project);
	const put = (root: string, label: string) => {
		const dir = join(root, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${label}\n---\n${label}`);
		return join(dir, "SKILL.md");
	};
	put(join(project, ".agent", "skills"), "legacy override");
	expect(context()).not.toContain("legacy override");
	expect(resolveInstallDirectory(project)).toBe(skillsDirectory());
	expect(resolveInstallDirectory(project, { local: true })).toBe(join(project, ".agents", "skills"));
	put(skillsDirectory(), "personal override");
	expect(context()).toContain("personal override");
	put(join(project, ".bedrock", "skills"), "bedrock override");
	expect(context()).toContain("bedrock override");
	const path = put(localSkillsDirectory(project), "project override");
	expect(context()).toContain("project override");
	expect(listAllSkills(project).filter((s) => s.name === name)).toEqual([
		{ name, description: "project override", valid: true, source: "project", path },
	]);
});

it("preserves linked Markdown references when a directory is installed and keeps them out of the starting prompt", () => {
	const root = fixture();
	const folder = join(root, "host");
	const references = join(folder, "references");
	mkdirSync(join(references, "node"), { recursive: true });
	writeFileSync(join(folder, "SKILL.md"), "See [RPC](references/node/client.md).");
	writeFileSync(join(references, "node", "client.md"), "# Examples\n\n---\nplain: data\n");
	writeFileSync(join(references, "local.sh"), "ignored");
	writeFileSync(join(references, ".notes.md"), "ignored");
	const { path } = addSkill(folder, root);
	const copy = join(skillsDirectory(), "host", "references");
	expect(readFileSync(join(copy, "node", "client.md"), "utf8")).toBe("# Examples\n\n---\nplain: data\n");
	expect(() => readFileSync(join(copy, "local.sh"))).toThrow("ENOENT");
	expect(() => readFileSync(join(copy, ".notes.md"))).toThrow("ENOENT");
	const prompt = skillContext(["host"]);
	expect(prompt).toContain(path);
	expect(prompt).not.toContain("# Examples");
	const single = join(root, "single");
	addSkill(join(folder, "SKILL.md"), root, single);
	expect(() => readFileSync(join(single, "host", "references", "node", "client.md"))).toThrow("ENOENT");
});

it("rejects invalid references without leaving a partially installed skill", () => {
	const root = fixture();
	const folder = join(root, "preview");
	const references = join(folder, "references");
	mkdirSync(references, { recursive: true });
	writeFileSync(join(folder, "SKILL.md"), "Read references.");
	writeFileSync(join(references, "valid.md"), "valid");
	writeFileSync(join(references, "too-big.md"), "x".repeat(24 * 1024 + 1));
	expect(() => addSkill(folder, root)).toThrow("24 KiB");
	expect(listSkills()).toEqual([]);
	rmSync(join(references, "too-big.md"));
	if (process.platform !== "win32") {
		symlinkSync(root, join(references, "link"));
		expect(() => addSkill(folder, root)).toThrow("link");
		expect(listSkills()).toEqual([]);
	}
});
