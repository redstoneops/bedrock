// @bedrock/tools: save a reusable Markdown skill into the project's .agents/skills/<name>/SKILL.md.
//
// Keeps project-local domain recipes, tricky build workflows, and proof/math
// tactics in `<workspace>/.agents/skills/` so future workers and missions reuse them.

import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { failure, resolveInside, type ToolContext, toDetails } from "./types.ts";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_BYTES = 24 * 1024;

const SAVE_SKILL_DESCRIPTION = `Save a reusable Markdown skill to \`.agents/skills/<name>/SKILL.md\` in the workspace.
Use this when you discover a non-obvious build/test procedure, domain pattern, debugging workflow, or math/proof recipe worth preserving for future runs in this repository.`;

const saveSkillParameters = obj({
	name: str({ description: "Lowercase kebab-case skill name (1-64 chars), e.g. 'lean-build-fix'." }),
	description: str({ description: "Short one-line description of when to use this skill (max 160 chars)." }),
	body: str({ description: "Markdown instructions for the skill (concrete steps, commands, pitfalls)." }),
	overwrite: opt(bool({ description: "Replace if the skill already exists (default false)." })),
});

export function createSaveSkillTool(ctx: ToolContext): AgentTool<typeof saveSkillParameters, JsonValue | undefined> {
	return {
		name: "save_skill",
		label: "Save Skill",
		description: SAVE_SKILL_DESCRIPTION,
		parameters: saveSkillParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof saveSkillParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const name = params.name.trim();
			if (name.length === 0 || name.length > 64 || !SKILL_NAME.test(name)) {
				return failure("skill name must be lowercase kebab-case (1-64 characters, e.g. 'debug-parser')");
			}
			const description = params.description
				.replace(/[\p{Cc}\p{Cf}\r\n]/gu, " ")
				.trim()
				.slice(0, 160);
			if (!description) return failure("skill description must be non-empty");
			const body = params.body.trim();
			if (!body) return failure("skill body must be non-empty");

			const safeDesc = JSON.stringify(description);
			const markdown = `---\nname: ${name}\ndescription: ${safeDesc}\n---\n\n${body}\n`;
			if (Buffer.byteLength(markdown, "utf8") > MAX_SKILL_BYTES) {
				return failure("skill document exceeds 24 KiB limit");
			}

			const relativePath = join(".agents", "skills", name, "SKILL.md");
			const resolved = resolveInside(ctx.workspace, relativePath);
			if (!resolved.ok) return failure(resolved.error);
			const permission = ctx.sandbox.check({ tool: "save_skill", paths: [resolved.absolute] });
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (
				permission.effect === "ask" &&
				!(
					ctx.onPermission &&
					(await ctx.onPermission({ tool: "save_skill", paths: [resolved.absolute] }, permission))
				)
			) {
				return failure(`not approved: ${permission.reason}`);
			}

			let existed: boolean;
			try {
				const directory = dirname(resolved.absolute);
				for (const path of [dirname(dirname(directory)), dirname(directory), directory]) {
					const stat = lstatSync(path, { throwIfNoEntry: false });
					if (stat && !stat.isDirectory()) return failure(`invalid skill directory: ${path}`);
				}
				const file = lstatSync(resolved.absolute, { throwIfNoEntry: false });
				if (file && !file.isFile()) return failure(`invalid skill file: ${resolved.relative}`);
				existed = Boolean(file);
				if (existed && !params.overwrite) {
					return failure(`skill "${name}" already exists at ${resolved.relative}`);
				}
				mkdirSync(directory, { recursive: true });
				writeFileSync(resolved.absolute, markdown, { encoding: "utf8", flag: params.overwrite ? "w" : "wx" });
			} catch (error) {
				return failure(`could not save skill "${name}": ${(error as Error).message}`);
			}
			return {
				content: [
					{
						type: "text",
						text: `${existed ? "updated" : "saved"} skill "${name}" at ${resolved.relative}`,
					},
				],
				details: toDetails({ name, path: resolved.relative, updated: existed }),
			};
		},
	};
}
