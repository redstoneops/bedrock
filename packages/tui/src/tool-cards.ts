// Compact transcript cards and /tools share the same public, bounded tool metadata.
import { stripVTControlCharacters } from "node:util";
import { failureRows, type ToolCallCard } from "@bedrock/protocol";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { AMBER, BOLD, CYAN, DIM, GRAY, GREEN, MINT, paint, RED, REDSTONE, STEEL } from "./style.ts";
import type { MissionView } from "./view.ts";

const editTools = new Set(["code", "edit", "apply_patch", "str_replace", "write"]);

// The action and outcome have distinct shapes even on monochrome terminals.
function actionMark(name: string): string {
	if (editTools.has(name)) return paint("±", AMBER);
	switch (name) {
		case "bash":
		case "python":
		case "compute":
			return paint("›", AMBER + BOLD);
		case "read":
		case "outline":
		case "ls":
			return paint("▤", STEEL);
		case "find":
		case "grep":
			return paint("⌕", STEEL);
		case "web_search":
		case "browser":
		case "web_fetch":
			return paint("◎", STEEL);
		case "create_extension":
			return paint("✦", AMBER);
		case "save_skill":
		case "use_skill":
			return paint("▥", MINT);
		case "task":
		case "subagent":
			return paint("◈", REDSTONE);
		case "checks":
		case "todo":
			return paint("≡", STEEL);
		default:
			return paint("◇", STEEL);
	}
}

/** Tool text must not move the cursor, change terminal state or smuggle extra status lines. */
export function toolText(text: string): string {
	return stripVTControlCharacters(text)
		.replaceAll("\t", "  ")
		.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, " ");
}

function title(card: ToolCallCard): string {
	const name = toolText(card.name);
	let label = toolText(card.label).trim();
	if (card.name === "code" && card.args?.dryRun === true && !label.startsWith("preview ")) label = `preview ${label}`;
	return label === name || label.startsWith(`${name} `) || label.startsWith(`${name}:`)
		? label
		: `${name}  ${label}`.trim();
}

function metadata(card: ToolCallCard, now: number): string {
	const parts: string[] = [];
	if (card.diffStat) {
		const { additions, deletions } = card.diffStat;
		parts.push(`${paint(`+${additions}`, GREEN)} ${paint(`-${deletions}`, RED)}`);
	}
	if (card.exitCode !== undefined) parts.push(paint(`exit ${card.exitCode}`, card.exitCode === 0 ? GREEN : RED));
	const start = Date.parse(card.startedAt);
	const end = card.status === "running" ? now : Date.parse(card.finishedAt ?? "");
	const ms = Math.max(0, card.durationMs ?? end - start);
	if (Number.isFinite(ms)) {
		const short = card.status === "running" ? `${Math.floor(ms / 1000)}s` : `${Math.round(ms)}ms`;
		parts.push(paint(ms < 1000 ? short : `${(ms / 1000).toFixed(1)}s`, DIM));
	}
	return parts.join(paint(" · ", GRAY));
}

function rows(card: ToolCallCard): string[] {
	const source = card.preview?.length ? card.preview : card.head ? [card.head] : [];
	return source
		.flatMap((row) => row.split("\n"))
		.slice(0, 80)
		.map(toolText);
}

function isChange(row: string): boolean {
	return /^[+-]/.test(row) && !/^(?:\+\+\+|---)\s/.test(row);
}

/** Keep both sides of a replacement visible even after a large group of deletions. */
function compact(rows: string[], edit: boolean, card: ToolCallCard): string[] {
	const content = rows.filter((row) => row.trim() && !row.startsWith("¶") && !/^exit -?\d+ · \d+ms$/.test(row));
	if (card.name === "use_skill" && content[0] === "---") {
		const end = content.indexOf("---", 1);
		if (end > 0 && content[end + 1]) return content.slice(end + 1, end + 3);
	}
	if (edit && card.status !== "error") {
		const changes = content.filter(isChange);
		if (changes.length <= 4 && changes.length) return changes;
		if (changes.length > 4) {
			const opposite = changes.findIndex((row) => row[0] !== changes[0][0]);
			return opposite >= 4
				? [...changes.slice(0, 2), ...changes.slice(opposite, opposite + 2)]
				: changes.slice(0, 4);
		}
	}
	if (card.status === "running") return content.slice(-4);
	const failed = card.status === "error" || (card.exitCode !== undefined && card.exitCode !== 0);
	if (card.name === "bash" && failed) {
		const positions = failureRows(content);
		if (positions.length) return positions.map((index) => content[index]);
	}
	const count = failed ? 3 : 2;
	// Test runners typically print their overall result at the end.
	return card.name === "bash" ? content.slice(-count) : content.slice(0, count);
}

/** Pipes have no cursor redraw or /tools drawer. Print the intent before potentially slow work. */
export function plainToolCall(card: ToolCallCard): string {
	if (card.status === "running") {
		const intent = card.reason ? `\n    ${toolText(card.reason)}` : "";
		return `  · ${title(card)}${intent}`;
	}
	const meta = stripVTControlCharacters(metadata(card, Date.now()));
	const summary = `  ${card.status === "ok" ? "✓" : "✗"} ${title(card)}  ${meta}`.trimEnd();
	const edit = editTools.has(card.name);
	if (!edit && card.name !== "bash" && card.status !== "error") return summary;
	const output = compact(rows(card), edit, card);
	return [summary, ...output.map((row) => `    ${row}`)].join("\n");
}

export function renderToolCard(
	card: ToolCallCard,
	width: number,
	badge: string,
	expanded: boolean,
	now: number,
): string[] {
	const failed = card.status === "error" || (card.exitCode !== undefined && card.exitCode !== 0);
	const running = card.status === "running";
	const icon = running ? paint("◐", AMBER) : failed ? paint("✗", REDSTONE) : paint("✓", MINT);
	const text = title(card);
	const meta = metadata(card, now);
	const status = `  ${badge}${icon} `;
	// Give up the decorative mark before truncating a label or wrapping its metadata.
	const available = width - visibleWidth(status);
	const needed = visibleWidth(text) + visibleWidth(meta) + 2;
	const showAction =
		available >= 20 && (needed + 2 <= available || (needed > available && visibleWidth(text) + 2 <= available));
	const prefix = showAction ? `${status}${actionMark(card.name)} ` : status;
	const room = Math.max(4, width - visibleWidth(prefix));
	const color = failed ? REDSTONE : running ? AMBER : "";
	const lines: string[] = [];
	if (visibleWidth(text) + visibleWidth(meta) + 2 <= room) {
		const gap = meta ? " ".repeat(room - visibleWidth(text) - visibleWidth(meta)) : "";
		lines.push(`${prefix}${paint(text, BOLD + color)}${gap}${meta}`);
	} else {
		const titleLines = expanded ? wrapTextWithAnsi(text, room) : [truncateToWidth(text, room, "…")];
		const indent = " ".repeat(visibleWidth(prefix));
		lines.push(...titleLines.map((line, i) => `${i === 0 ? prefix : indent}${paint(line, BOLD + color)}`));
		if (meta) lines.push(...wrapTextWithAnsi(meta, room).map((row) => indent + row));
	}

	const rail = paint("    │ ", failed ? REDSTONE : GRAY);
	const inner = Math.max(4, width - visibleWidth(rail));
	const add = (row: string, style: string) => {
		const visible = expanded ? wrapTextWithAnsi(row, inner) : [truncateToWidth(row, inner, "…")];
		lines.push(...visible.map((line) => rail + paint(line, style)));
	};
	if (card.reason) add(toolText(card.reason).trim(), STEEL);
	const edit = editTools.has(card.name);
	const all = rows(card);
	const preview = expanded
		? all.filter((row, i) => i !== 0 || card.exitCode === undefined || !/^exit -?\d+ · \d+ms$/.test(row))
		: compact(all, edit, card);
	for (const row of preview) {
		const color =
			edit && isChange(row)
				? row.startsWith("+")
					? GREEN
					: RED
				: failed
					? RED
					: edit && row.startsWith("@@")
						? CYAN
						: GRAY;
		add(row, color);
	}
	if (!expanded && all.length > preview.length + 2) lines.push(paint("    └ /tools for details", DIM));
	return lines.map((line) => truncateToWidth(line, width, "…"));
}

// Finished cards are immutable observations. Retain their expanded rows while a live
// clock or an output update redraws the panel. The view replaces in-flight cards.
const expandedRows = new WeakMap<ToolCallCard, { width: number; badge: string; rows: string[] }>();

function expandedCard(card: ToolCallCard, width: number, badge: string, now: number): string[] {
	if (card.status === "running") return renderToolCard(card, width, badge, true, now);
	const cached = expandedRows.get(card);
	if (cached?.width === width && cached.badge === badge) return cached.rows;
	const rows = renderToolCard(card, width, badge, true, now);
	expandedRows.set(card, { width, badge, rows });
	return rows;
}

/** Read only public labels and summaries. Raw tool arguments can contain secrets or entire files. */
export function toolDetails(view: MissionView, query: string, width: number, now = Date.now()): string[] {
	const terms = query.toLowerCase().split(/\s+/);
	const lines: string[] = [];
	for (const { card } of view.newestFirst()) {
		if (!card) continue;
		const match = `${title(card)} ${card.status} ${toolText(card.reason ?? "")}`.toLowerCase();
		if (!terms.every((term) => match.includes(term))) continue;
		const index = view.workerIndex(card.workerId);
		const badge = view.workers.size > 1 && index ? paint(`w${index} `, CYAN) : "";
		if (lines.length) lines.push("");
		lines.push(...expandedCard(card, width, badge, now));
	}
	return lines.length ? lines : [query ? "No matching calls. Try /tools." : "No tool calls recorded yet."];
}
