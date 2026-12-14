import type { ChatContext, ContextReport } from "@bedrock/core";
import type { MissionApp } from "@bedrock/tui";

const count = (n: number) => n.toLocaleString("en-US");

export function contextLabel(report: ContextReport): string {
	const mode = report.compactUntil ? "compact" : report.activeTokens < report.tokens ? "auto" : "full";
	return `${count(report.messages)} messages  ·  ~${count(report.activeTokens)} tokens  ·  ${mode}  /context`;
}

function describe(report: ContextReport): string[] {
	const filled = report.budget ? Math.min(16, Math.round((16 * report.activeTokens) / report.budget)) : 0;
	const meter = report.budget
		? `${"▰".repeat(filled)}${"▱".repeat(16 - filled)}  ~${count(report.activeTokens)} / ${count(report.budget)} tokens`
		: "Automatic budget set when the model connects";
	return [
		`▤  History      ${count(report.messages)} messages  ·  ~${count(report.tokens)} tokens`,
		`◫  Model input  ${count(report.activeMessages)} messages  ·  ~${count(report.activeTokens)} tokens`,
		`   ${meter}`,
		report.compactUntil
			? `   Manual checkpoint through message ${report.compactUntil}`
			: "   Automatic compaction enabled",
	];
}

/** Inspect the model projection without spending tokens or submitting a turn. */
export function contextCommand(
	app: MissionApp,
	command: string,
	args: string,
	get: () => ChatContext[],
	save?: () => void,
): boolean {
	if (command !== "compact" && command !== "context") return false;
	if (args && !(command === "context" && args === "full")) {
		app.note("Use /context, /compact or /context full.");
		return true;
	}
	const contexts = get();
	if (!contexts.length) {
		app.note(
			app.view.layout === "chat"
				? "Send a prompt or /resume a chat to inspect its context."
				: "No active worker. Use /resume for saved missions or bedrock quick for a continuous chat.",
		);
		return true;
	}
	if (command === "context" && !args) {
		app.showPanel("◫  CONTEXT  ·  working memory", [
			...contexts.flatMap((context, i) => [
				...(contexts.length > 1 ? [`Worker ${i + 1}`] : []),
				...describe(context.inspect()),
				"",
			]),
			"Estimates cover conversation messages only. The meter shows the soft budget.",
			"",
			"◇  /compact       Summarize older turns locally",
			"↶  /context full  Undo the manual checkpoint",
			"   PgUp / PgDn    Browse original messages",
		]);
		return true;
	}
	let changed = false;
	for (const context of contexts) {
		const before = context.inspect();
		if (args === "full") {
			if (!before.compactUntil) continue;
			context.restore();
		} else if (!context.compact()) continue;
		changed = true;
		const after = context.inspect();
		app.note(
			`${args === "full" ? "Manual checkpoint removed" : "Context compacted"} · ~${count(before.activeTokens)} → ~${count(after.activeTokens)} tokens · all ${after.messages} messages kept`,
		);
		if (app.view.layout === "chat") app.view.contextLabel = contextLabel(after);
	}
	if (changed) save?.();
	else
		app.note(
			args === "full"
				? "Automatic mode is already active."
				: "Nothing to compact yet. Keeping the opening prompt and recent turns.",
		);
	return true;
}
