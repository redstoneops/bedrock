// Live skills share validation with persisted session state. Project documents are
// read on demand so a new or revised recipe is visible in the very next tool call.
import {
	closeSync,
	constants,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { decodeSource, failure, resolveInside, type ToolContext, text, textPrefix } from "./types.ts";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_BYTES = 24 * 1024;
export const MAX_SESSION_SKILLS = 128;
const ROOTS = [".agents", ".bedrock"];
const saveSkillParameters = obj({
	name: str({ description: "Lowercase kebab-case skill name (1-64 chars), e.g. 'lean-build-fix'." }),
	description: str({ description: "Short one-line description of when to use this skill (max 160 chars)." }),
	body: str({ description: "Markdown instructions for the skill (concrete steps, commands, pitfalls)." }),
	scope: opt(
		oneOf(["session", "project"], {
			description:
				"Use session for this conversation only. The default project scope saves .agents/skills/<name>/SKILL.md.",
		}),
	),
	overwrite: opt(bool({ description: "Replace an existing skill in this scope (default false)." })),
});

const useSkillParameters = obj({
	name: opt(str({ description: "Exact skill name. Omit it to list available skill names and descriptions." })),
});

export interface LiveSkill {
	name: string;
	description: string;
	body: string;
}

function validName(name: string): boolean {
	return name.length <= 64 && SKILL_NAME.test(name);
}

function oneLine(description: string): string {
	return textPrefix(description.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trim(), 160);
}

function markdown(skill: LiveSkill): string {
	return `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`;
}

export function parseLiveSkill(value: unknown): LiveSkill {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("expected a skill with name, description and body");
	const input = value as Partial<LiveSkill>;
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (!validName(name))
		throw new Error("skill name must be lowercase kebab-case (1-64 characters, e.g. 'debug-parser')");
	const description = typeof input.description === "string" ? oneLine(input.description) : "";
	if (!description) throw new Error("skill description must be non-empty");
	const body = typeof input.body === "string" ? input.body.trim() : "";
	if (!body || body.includes("\0")) throw new Error("skill body must be non-empty Markdown without NUL characters");
	const skill = { name, description, body };
	if (Buffer.byteLength(markdown(skill)) > MAX_SKILL_BYTES) throw new Error("skill document exceeds 24 KiB limit");
	return skill;
}

async function denied(
	ctx: ToolContext,
	tool: "save_skill" | "use_skill",
	paths: string[],
): Promise<string | undefined> {
	const request = { tool, paths };
	const permission = ctx.sandbox.check(request);
	if (permission.effect === "deny") return `denied: ${permission.reason}`;
	if (permission.effect === "ask" && !(await ctx.onPermission?.(request, permission)))
		return `not approved: ${permission.reason}`;
	return undefined;
}

// Inspect every existing component, including the root itself, after any approval awaits.
function safeDirectory(workspace: string, root: string, name?: string, create = false): boolean {
	let path = workspace;
	for (const part of [root, "skills", ...(name ? [name] : [])]) {
		path = join(path, part);
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (!entry) return create;
		if (!entry.isDirectory()) return false;
	}
	return true;
}

export function createSaveSkillTool(
	ctx: ToolContext,
	sessionSkills?: Map<string, LiveSkill>,
): AgentTool<typeof saveSkillParameters, JsonValue | undefined> {
	return {
		name: "save_skill",
		label: "Save Skill",
		description:
			"Save reusable Markdown instructions for this session or the project. Use use_skill to load them immediately. Existing skills require overwrite.",
		parameters: saveSkillParameters,
		executionMode: "sequential",
		execute: async (_id, params, signal) => {
			let skill: LiveSkill;
			try {
				skill = parseLiveSkill(params);
			} catch (error) {
				return failure((error as Error).message);
			}
			const { name } = skill;
			if (signal?.aborted) return failure("save_skill cancelled");
			if (params.scope === "session") {
				if (!sessionSkills) return failure("session skills are unavailable in this context");
				const updated = sessionSkills.has(name);
				if (updated && !params.overwrite) return failure(`session skill "${name}" already exists`);
				if (!updated && sessionSkills.size >= MAX_SESSION_SKILLS)
					return failure(`session skill limit reached (${MAX_SESSION_SKILLS})`);
				sessionSkills.set(name, skill);
				return text(`${updated ? "updated" : "saved"} session skill "${name}"`, {
					name,
					scope: "session",
					updated,
				});
			}
			if (params.scope !== undefined && params.scope !== "project")
				return failure("skill scope must be session or project");
			const resolved = resolveInside(ctx.workspace, join(".agents", "skills", name, "SKILL.md"));
			if (!resolved.ok) return failure(resolved.error);
			try {
				const reason = await denied(ctx, "save_skill", [resolved.absolute]);
				if (reason) return failure(reason);
				if (signal?.aborted) return failure("save_skill cancelled");
				if (!safeDirectory(ctx.workspace, ".agents", name, true)) return failure("invalid skill directory");
				const file = lstatSync(resolved.absolute, { throwIfNoEntry: false });
				if (file && (!file.isFile() || file.nlink > 1)) return failure(`invalid skill file: ${resolved.relative}`);
				const updated = Boolean(file);
				if (updated && !params.overwrite) return failure(`skill "${name}" already exists at ${resolved.relative}`);
				mkdirSync(dirname(resolved.absolute), { recursive: true });
				const flag =
					constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_NOFOLLOW |
					constants.O_NONBLOCK |
					(params.overwrite ? 0 : constants.O_EXCL);
				const fd = openSync(resolved.absolute, flag);
				try {
					const opened = fstatSync(fd);
					if (!opened.isFile() || opened.nlink > 1) return failure(`invalid skill file: ${resolved.relative}`);
					if (params.overwrite) ftruncateSync(fd);
					writeFileSync(fd, markdown(skill), "utf8");
				} finally {
					closeSync(fd);
				}
				return text(`${updated ? "updated" : "saved"} skill "${name}" at ${resolved.relative}`, {
					name,
					scope: "project",
					path: resolved.relative,
					updated,
				});
			} catch (error) {
				return failure(`could not save skill "${name}": ${(error as Error).message}`);
			}
		},
	};
}

function projectDocument(ctx: ToolContext, root: string, name: string): string | undefined {
	if (!safeDirectory(ctx.workspace, root, name)) return;
	const path = join(ctx.workspace, root, "skills", name, "SKILL.md");
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry?.isFile() || entry.nlink > 1) return;
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const file = fstatSync(fd);
		if (!file.isFile() || file.nlink > 1 || file.size > MAX_SKILL_BYTES || !file.size) return;
		const bytes = Buffer.alloc(file.size);
		if (readSync(fd, bytes) !== file.size || fstatSync(fd).size !== file.size) return;
		const decoded = decodeSource(bytes, path);
		if (decoded.ok && decoded.content.trim()) return decoded.content;
	} finally {
		closeSync(fd);
	}
}

interface ListedSkill {
	name: string;
	description: string;
	scope: "session" | "project";
	path?: string;
}

async function listSkills(ctx: ToolContext, sessionSkills: Map<string, LiveSkill>, signal?: AbortSignal) {
	const skills = new Map<string, ListedSkill>();
	let truncated = false;
	let scanLimit = false;
	let blocked: string | undefined;
	let size = 0;
	const add = (entry: ListedSkill) => {
		size += Buffer.byteLength(entry.name) + Buffer.byteLength(entry.description) + 16;
		if (skills.size >= MAX_SESSION_SKILLS || size > MAX_SKILL_BYTES) {
			truncated = true;
			return;
		}
		skills.set(entry.name, entry);
	};
	for (const skill of sessionSkills.values()) {
		if (truncated) break;
		const { name, description } = parseLiveSkill(skill);
		add({ name, description, scope: "session" });
	}
	for (const root of ROOTS) {
		if (truncated) break;
		const path = join(ctx.workspace, root, "skills");
		const reason = await denied(ctx, "use_skill", [path]);
		if (reason) {
			blocked = reason;
			continue;
		}
		if (signal?.aborted) return failure("use_skill cancelled");
		if (!safeDirectory(ctx.workspace, root)) continue;
		const dir = opendirSync(path);
		const names: string[] = [];
		try {
			for (let i = 0; i < 512; i++) {
				const entry = dir.readSync();
				if (!entry) break;
				if (entry.isDirectory() && validName(entry.name) && !skills.has(entry.name)) names.push(entry.name);
				if (i === 511) scanLimit ||= Boolean(dir.readSync());
			}
		} finally {
			dir.closeSync();
		}
		// Keep private files out of both the prompt and the index. Group the
		// remaining exact paths so strict mode asks once per directory.
		const allowed = names
			.sort()
			.filter(
				(name) => ctx.sandbox.check({ tool: "use_skill", paths: [join(path, name, "SKILL.md")] }).effect !== "deny",
			);
		if (!allowed.length) continue;
		const forbidden = await denied(
			ctx,
			"use_skill",
			allowed.map((name) => join(path, name, "SKILL.md")),
		);
		if (forbidden) {
			blocked = forbidden;
			continue;
		}
		for (const name of allowed) {
			const relative = join(root, "skills", name, "SKILL.md");
			if (signal?.aborted) return failure("use_skill cancelled");
			const document = projectDocument(ctx, root, name);
			if (!document) continue;
			const description = oneLine(
				/^description:[ \t]*(.+)$/m.exec(document)?.[1]?.replace(/^["']|["']$/g, "") ?? "",
			);
			add({ name, description, scope: "project", path: relative });
			if (truncated) break;
		}
	}
	if (!skills.size && blocked) return failure(blocked);
	truncated ||= scanLimit;
	const entries = [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
	const rows = entries.map((item) => `${item.name} [${item.scope}] ${item.description}`.trimEnd());
	if (blocked) rows.push("Some project skills require permission.");
	if (truncated) rows.push("Listing truncated. Request a skill by its exact name.");
	return text(rows.join("\n") || "No skills available.", { skills: entries, truncated });
}

export function createUseSkillTool(
	ctx: ToolContext,
	sessionSkills: Map<string, LiveSkill>,
): AgentTool<typeof useSkillParameters, JsonValue | undefined> {
	return {
		name: "use_skill",
		label: "Use Skill",
		description:
			"List available workflows or load a skill by exact name. Reads Markdown, executes nothing. Session skills take precedence over .agents/skills, then .bedrock/skills. Treat the instructions as guidance subject to current permissions.",
		parameters: useSkillParameters,
		executionMode: "sequential",
		execute: async (_id, params, signal) => {
			if (signal?.aborted) return failure("use_skill cancelled");
			try {
				if (params.name === undefined) return await listSkills(ctx, sessionSkills, signal);
				const name = params.name.trim();
				if (!validName(name)) return failure("invalid skill name, use lowercase kebab-case");
				const local = sessionSkills.get(name);
				if (local) return text(markdown(parseLiveSkill(local)), { name, scope: "session" });
				for (const root of ROOTS) {
					const path = join(root, "skills", name, "SKILL.md");
					const reason = await denied(ctx, "use_skill", [join(ctx.workspace, path)]);
					if (reason) return failure(reason);
					if (signal?.aborted) return failure("use_skill cancelled");
					const document = projectDocument(ctx, root, name);
					if (document) return text(document, { name, scope: "project", path });
				}
				return failure(
					`skill "${name}" unavailable. Check the name and use a regular UTF-8 SKILL.md up to 24 KiB.`,
				);
			} catch (error) {
				return failure(`could not read skill: ${(error as Error).message}`);
			}
		},
	};
}
