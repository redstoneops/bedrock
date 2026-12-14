// @bedrock/tools: every built-in tool, assembled for a session.

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createArtifactTool } from "./artifact-tool.ts";
import { BackgroundTasks, createTaskTool } from "./background.ts";
import { createBashTool } from "./bash.ts";
import { createBrowserTool } from "./browser.ts";
import { createCodeTool } from "./code.ts";
import { createComputeTool } from "./compute.ts";
import { createEditTool, createReadTool, createWriteTool } from "./files.ts";
import { createOutlineTool } from "./outline.ts";
import { createApplyPatchTool, createStrReplaceTool } from "./patch.ts";
import { createFindTool, createGrepTool, createListTool } from "./search.ts";
import { createSaveSkillTool } from "./skill-tool.ts";
import { createAskTool, createTodoTool } from "./todo.ts";
import type { ToolContext } from "./types.ts";
import { createWebFetchTool, createWebSearchTool, type WebToolsOptions } from "./web.ts";

export type EditTool = "hashline" | "str_replace" | "patch";

export interface ToolRegistryOptions {
	/** Tools to leave out, by name. */
	exclude?: string[];
	/** Edit tools to expose (default: hashline). One primary format per model family works best. */
	edits?: EditTool[];
	/** Explicit opt-in. No web tool is exposed by the default registry. */
	web?: WebToolsOptions;
}

/** The single-file code tool is available alongside the selected patch formats. */
export function createTools(ctx: ToolContext, options: ToolRegistryOptions = {}): AgentTool[] {
	const edits = options.edits ?? ["hashline"];
	const excluded = new Set(options.exclude ?? []);
	if (!excluded.has("task")) ctx.background ??= new BackgroundTasks(ctx.artifacts);
	const tools: AgentTool[] = [
		createReadTool(ctx),
		createCodeTool(ctx) as AgentTool,
		createWriteTool(ctx),
		...(edits.includes("hashline") ? [createEditTool(ctx) as AgentTool] : []),
		...(edits.includes("str_replace") ? [createStrReplaceTool(ctx) as AgentTool] : []),
		...(edits.includes("patch") ? [createApplyPatchTool(ctx) as AgentTool] : []),
		createArtifactTool(ctx),
		createOutlineTool(ctx),
		createComputeTool(ctx),
		createSaveSkillTool(ctx),
		createGrepTool(ctx),
		createFindTool(ctx),
		createListTool(ctx),
		createBashTool(excluded.has("task") ? { ...ctx, background: undefined } : ctx),
		...(!excluded.has("task") ? [createTaskTool(ctx) as AgentTool] : []),
		createTodoTool(ctx),
		createAskTool(ctx),
		...(options.web?.search || options.web?.braveKey ? [createWebSearchTool(ctx, options.web.braveKey)] : []),
		...(options.web?.hosts?.length
			? [createWebFetchTool(ctx, options.web.hosts), createBrowserTool(ctx, options.web.hosts)]
			: []),
	];
	return tools.filter((tool) => !excluded.has(tool.name));
}

/** Release the resources owned by a registry when its session or worker ends. */
export async function closeTools(ctx: ToolContext): Promise<void> {
	await Promise.all([ctx.background?.close(), ctx.browser?.close()]);
}

export { createArtifactTool } from "./artifact-tool.ts";
export { type BackgroundTaskRow, BackgroundTasks, createTaskTool } from "./background.ts";
export { createBashTool, extractErrorDigest, looksLikeNetworkDenial } from "./bash.ts";
export { BrowserSession, createBrowserTool } from "./browser.ts";
export { createCodeTool } from "./code.ts";
export { createComputeTool } from "./compute.ts";
export { describeToolCall, patchPaths, patchPathsFromApplyPatch } from "./describe.ts";
export { diffStat, unifiedDiff } from "./diff.ts";
export { createEditTool, createReadTool, createWriteTool, currentHeader, removeForTest } from "./files.ts";
export {
	applySection,
	contentTag,
	parsePatch,
	parseSectionHeader,
	renderTaggedFile,
	sectionHeader,
	splitLines,
	TAG_LENGTH,
} from "./hashline.ts";
export type { FinishReport, LedgerSink } from "./ledger-tool.ts";
export { createFinishTool, createLedgerTool } from "./ledger-tool.ts";
export { type LiveEntry, LiveSession, type LiveSnapshot, liveBindings } from "./live.ts";
export { createOutlineTool, extractSymbols, type SymbolItem } from "./outline.ts";
export { applyHunks, createApplyPatchTool, createStrReplaceTool, parseApplyPatch } from "./patch.ts";
export { createFindTool, createGrepTool, createListTool, globMatch, walkFiles } from "./search.ts";
export { createSaveSkillTool, createUseSkillTool, type LiveSkill } from "./skill-tool.ts";
export { createAskTool, createTodoTool } from "./todo.ts";
export type { TodoItem, ToolContext } from "./types.ts";
export { failure, resolveInside, runSandboxed, text, toDetails } from "./types.ts";
export { createWebFetchTool, createWebSearchTool, htmlToText, type WebToolsOptions } from "./web.ts";
export { federatedSearch, SEARCH_SOURCES, type SearchHit } from "./web-sources.ts";
