import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, expect, it } from "vitest";
import {
	createSaveSkillTool,
	createUseSkillTool,
	type LiveSkill,
	MAX_SESSION_SKILLS,
	parseLiveSkill,
} from "../src/skill-tool.ts";
import type { ToolContext } from "../src/types.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-skill-"));
	roots.push(workspace);
	const ctx: ToolContext = {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
	const session = new Map<string, LiveSkill>();
	const write = (path: string, body: string) => {
		const full = join(workspace, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, body);
		return full;
	};
	return {
		ctx,
		workspace,
		session,
		write,
		save: createSaveSkillTool(ctx, session),
		use: createUseSkillTool(ctx, session),
	};
}
const skill = { name: "check-types", description: "Typecheck the project", body: "Run `npm run check`." };
const target = ".agents/skills/check-types/SKILL.md";

it("makes session skills immediately available without persisting or silently falling back to disk", async () => {
	const { ctx, session, workspace, save, use } = setup();
	const local = { ...skill, scope: "session" as const };
	expect((await createSaveSkillTool(ctx).execute("missing", local)).isError).toBe(true);
	expect((await save.execute("save", local)).details).toMatchObject({
		name: skill.name,
		scope: "session",
		updated: false,
	});
	expect(session.get(skill.name)).toEqual(skill);
	expect((await save.execute("duplicate", local)).isError).toBe(true);
	expect((await save.execute("update", { ...local, overwrite: true, body: "Revised steps" })).details).toMatchObject({
		updated: true,
	});
	expect((await use.execute("list", {})).details).toMatchObject({
		skills: [{ name: skill.name, description: skill.description, scope: "session" }],
	});
	expect(JSON.stringify((await use.execute("get", { name: skill.name })).content)).toContain("Revised steps");
	expect((await createUseSkillTool(ctx, new Map()).execute("another", { name: skill.name })).isError).toBe(true);
	expect(existsSync(join(workspace, ".agents"))).toBe(false);
});

it("refreshes both project roots on each call and resolves a name only once in priority order", async () => {
	const { write, session, save, use, workspace } = setup();
	const get = async () => JSON.stringify((await use.execute("get", { name: skill.name })).content);
	write(".agent/skills/unrelated/SKILL.md", "Unrelated");
	write(".bedrock/skills/check-types/SKILL.md", "Fallback");
	expect(await get()).toContain("Fallback");
	expect((await save.execute("default", skill)).isError).toBeUndefined();
	expect(await get()).toContain(skill.body);
	write(target, "Revised project instructions");
	expect(await get()).toContain("Revised project instructions");
	await save.execute("session", { ...skill, scope: "session", body: "Local only" });
	expect(await get()).toContain("Local only");
	const listing = await use.execute("list", {});
	expect(listing.details).toMatchObject({ skills: [{ name: skill.name, scope: "session" }] });
	expect(JSON.stringify(listing)).not.toContain("Local only");
	session.clear();
	expect(await get()).toContain("Revised project instructions");
	expect(readFileSync(join(workspace, target), "utf8")).toBe("Revised project instructions");
});

it.each([".agents", ".agents/skills", ".agents/skills/check-types", target])(
	"refuses symlinks at %s even when overwriting",
	async (link) => {
		const { workspace, write, save, use } = setup();
		const full = write(`real/${target}`, "Do not follow");
		const alias = join(workspace, link);
		mkdirSync(dirname(alias), { recursive: true });
		symlinkSync(join(workspace, "real", link), alias);
		expect((await use.execute("load", { name: skill.name })).isError).toBe(true);
		expect(JSON.stringify(await use.execute("list", {}))).not.toContain(skill.name);
		expect((await save.execute("replace", { ...skill, overwrite: true })).isError).toBe(true);
		expect(readFileSync(full, "utf8")).toBe("Do not follow");
	},
);

it("checks permission for listing, reading and saving, including protected files within an allowed root", async () => {
	const { write, ctx, workspace, use, save } = setup();
	const file = write(target, "Project steps");
	ctx.sandbox = new Sandbox({ workspace, preset: "strict", autonomous: false });
	expect((await use.execute("list", {})).isError).toBe(true);
	expect((await use.execute("read", { name: skill.name })).isError).toBe(true);
	expect((await save.execute("write", { ...skill, overwrite: true })).isError).toBe(true);
	const approved: string[] = [];
	ctx.onPermission = async (request) => {
		approved.push(request.tool);
		return true;
	};
	expect((await use.execute("read", { name: skill.name })).isError).toBeUndefined();
	expect(approved).toContain("use_skill");
	ctx.sandbox = new Sandbox({ workspace, preset: "yolo", autonomous: false, privatePaths: [file] });
	expect((await use.execute("read", { name: skill.name })).isError).toBe(true);
	expect(JSON.stringify(await use.execute("list", {}))).not.toContain(skill.name);
});

it("refuses invalid names, NULs and oversized documents without serving partial instructions", async () => {
	const { write, save, use } = setup();
	for (const name of ["", "../outside", "Bad", "x".repeat(65)])
		expect((await use.execute("invalid", { name })).isError).toBe(true);
	for (const body of ["a\0b", "x".repeat(24 * 1024 + 1)]) {
		expect((await save.execute("invalid", { ...skill, scope: "session", body })).isError).toBe(true);
		write(target, body);
		expect((await use.execute("large", { name: skill.name })).isError).toBe(true);
		expect(JSON.stringify(await use.execute("list", {}))).not.toContain(skill.name);
	}
});

it("validates restored skills with the same rules as live sessions and drops unrelated fields", () => {
	expect(parseLiveSkill({ ...skill, scope: "session", extra: true })).toEqual(skill);
	for (const value of [
		undefined,
		42,
		{},
		{ ...skill, name: "../bad" },
		{ ...skill, description: " " },
		{ ...skill, body: "x".repeat(24 * 1024) },
	]) {
		expect(() => parseLiveSkill(value)).toThrow(/skill/);
	}
});

it("caps new session entries while allowing a replacement at capacity", async () => {
	const { save, session, use } = setup();
	for (let index = 0; index < MAX_SESSION_SKILLS; index++) {
		const name = `task-${index}`;
		session.set(name, { ...skill, name });
	}
	const local = { ...skill, scope: "session" as const };
	expect((await save.execute("excess", local)).isError).toBe(true);
	expect((await save.execute("replace", { ...local, name: "task-0", overwrite: true })).isError).toBeUndefined();
	expect((await use.execute("list", {})).details).toMatchObject({ truncated: false });
});

it("keeps local skills available when a project listing is denied", async () => {
	const { workspace, ctx, save, use } = setup();
	await save.execute("session", { ...skill, scope: "session" });
	ctx.sandbox = new Sandbox({ workspace, preset: "strict", autonomous: false });
	expect((await use.execute("list", {})).details).toMatchObject({ skills: [{ name: skill.name, scope: "session" }] });
});

it("groups file permissions without opening a link substituted during approval", async () => {
	const { workspace, ctx, write, use } = setup();
	const original = write(target, "safe");
	const other = write("unused.md", "not part of a skill");
	write(".agents/skills/second/SKILL.md", "another document");
	ctx.sandbox = new Sandbox({ workspace, preset: "strict", autonomous: false });
	const groups: string[][] = [];
	ctx.onPermission = async ({ paths }) => {
		if (paths?.includes(original)) {
			groups.push(paths);
			rmSync(original);
			symlinkSync(other, original);
		}
		return true;
	};
	const list = await use.execute("list", {});
	expect(groups).toHaveLength(1);
	expect(groups[0]).toHaveLength(2);
	expect(list.details).toMatchObject({ skills: [{ name: "second" }] });
});
