// @bedrock/tui: Mission Control rendering on pi-tui primitives.
//
// Rendering is a pure function of the view, the width and the height. Every line
// is clipped with pi-tui's ANSI-aware `truncateToWidth`, so colors and wide
// characters never break the layout. Assistant text goes through pi-tui's
// Markdown component, cached per message so streaming re-renders stay cheap.

import { Markdown, type MarkdownTheme, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { activityLabel, signal, spinner, WIRE_WIDTH } from "./activity.ts";
import { fit, wrap } from "./columns.ts";
import { livePanel } from "./live-panel.ts";
import { progressDetail, progressHint, progressPanel } from "./progress.ts";
import {
	AMBER,
	BLUE,
	BOLD,
	CYAN,
	DIM,
	GRAY,
	GREEN,
	ITALIC,
	MAGENTA,
	MINT,
	paint,
	RED,
	REDSTONE,
	RESET,
	STEEL,
	STRIKE,
	UNDERLINE,
	YELLOW,
} from "./style.ts";
import { renderToolCard, toolDetails, toolText } from "./tool-cards.ts";
import { type ConversationLine, MissionView, partialDetails, resultLabel, reviewDetails } from "./view.ts";
import { renderWelcome } from "./welcome.ts";

export { FRAME_MS } from "./activity.ts";
export { fit, wrap } from "./columns.ts";
export { paint, REDSTONE } from "./style.ts";
export { renderWelcome } from "./welcome.ts";

/** The Markdown theme for assistant messages. */
export const MARKDOWN_THEME: MarkdownTheme = {
	heading: (text) => paint(text, `${BOLD}${AMBER}`),
	link: (text) => paint(text, `${UNDERLINE}${STEEL}`),
	linkUrl: (text) => paint(text, GRAY),
	code: (text) => paint(text, AMBER),
	codeBlock: (text) => paint(text, MINT),
	codeBlockBorder: (text) => paint(text, GRAY),
	quote: (text) => paint(text, ITALIC),
	quoteBorder: (text) => paint(text, GRAY),
	hr: (text) => paint(text, GRAY),
	listBullet: (text) => paint(text, REDSTONE),
	bold: (text) => paint(text, BOLD),
	italic: (text) => paint(text, ITALIC),
	strikethrough: (text) => paint(text, STRIKE),
	underline: (text) => paint(text, UNDERLINE),
};

function money(value: number): string {
	return `$${value.toFixed(2)}`;
}

function duration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	if (hours > 0) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${seconds}s`;
}

/** A compact progress bar: `▰▰▰▱▱`. */
export function bar(fraction: number, cells = 8, color = CYAN): string {
	const filled = Math.max(0, Math.min(cells, Math.round(fraction * cells)));
	return `${paint("▰".repeat(filled), color)}${paint("▱".repeat(cells - filled), GRAY)}`;
}

/** Keep the header stable. Active work has its own row, independent of goal and model length. */
export function renderHeader(view: MissionView, width: number): string {
	const mark = paint(
		"◆",
		view.proof?.finalState === "passed" ? GREEN : view.proof && !view.proof.review ? YELLOW : REDSTONE,
	);
	const brand = `${mark} ${paint("Bedrock", BOLD)}`;
	const relentless = view.relentless ? ` ${paint("RELENTLESS", BOLD + YELLOW)}` : "";
	const model = toolText(view.model || "auto");
	if (view.accountPending || (!view.busy && !view.proof && !view.goal)) {
		const mode = view.accountPending ? "Account" : view.layout === "chat" ? "quick" : "Mission Control";
		const title = `${brand}  ${paint(mode, DIM)}${relentless}`;
		const room = width - visibleWidth(title) - 2;
		if (room < 8) return fit(title, width);
		const name = truncateToWidth(model, room, "…");
		return fit(title, width - visibleWidth(name)) + paint(name, DIM);
	}
	const cycle = view.autoImprove;
	const phase = cycle
		? `↻ ${cycle.phase} ${cycle.round}/${cycle.total}`
		: view.layout === "chat"
			? "quick"
			: view.phase;
	const divider = paint(" · ", DIM);
	const title = `${brand}${divider}${paint(phase, view.busy ? BOLD + AMBER : BOLD)}${relentless}`;
	const goal = view.goal && view.goal !== "quick" ? toolText(view.goal).replace(/\s+/g, " ") : "";
	const total = !view.busy && view.proof ? divider + duration(view.proof.cost.wallClockMs) : "";
	let spend = money(view.costUsd) + (view.budgetUsd ? `/${money(view.budgetUsd)}` : "") + total;
	// Reserve the phase and numeric totals first. Only add the meter when this
	// still leaves room for the model and the start of the goal.
	const titleWidth = visibleWidth(title);
	let room = width - titleWidth - visibleWidth(spend) - 2;
	if (room < 0) return fit(title, width);
	const modelWidth = visibleWidth(model);
	// Long provider paths can yield their prefix. Keep auto (...) balanced.
	const goalSpace = goal && modelWidth > 32 ? 15 : 0;
	const keepPrefix = model.includes("(") || modelWidth + goalSpace <= room - 3;
	const name = keepPrefix ? model : model.split("/").at(-1) || model;
	if (view.budgetUsd && room >= visibleWidth(name) + 10 + (goal ? 9 : 0)) {
		const ratio = view.costUsd / view.budgetUsd;
		spend = `${bar(ratio, 6, ratio > 0.8 ? RED : GREEN)} ${spend}`;
		room -= 7;
	}
	const badge = room >= 8 ? paint(truncateToWidth(name, room - 3, "…"), GRAY) + divider : "";
	const right = badge + spend;
	const leftWidth = width - visibleWidth(right) - 2;
	const left = goal && leftWidth >= titleWidth + 6 ? title + divider + goal : title;
	return `${fit(left, leftWidth)}  ${right}`;
}

function sideTime(view: MissionView, now: number): string {
	const { busy, startedAt } = view.sideChat;
	return busy && startedAt !== undefined ? ` · ${duration(Math.max(0, now - startedAt))}` : "";
}

/** The line under the header: live activity while busy, otherwise the status or the pending question. */
export function renderStatus(view: MissionView, width: number, now = Date.now()): string {
	if (view.interruptHint) return fit(paint(view.interruptHint, `${BOLD}${YELLOW}`), width);
	if (view.question) return fit(paint(`? ${view.question}`, `${BOLD}${YELLOW}`), width);
	const { open, busy, unread } = view.sideChat;
	const backgroundSide = !open && (busy || unread);
	const sideLabel = unread ? (unread === "assistant" ? " · reply ready" : " · new notice") : sideTime(view, now);
	if (backgroundSide && !view.busy && !view.accountPending) {
		const icon = busy ? spinner(view, now, view.sideChat.startedAt) : paint("◆", AMBER);
		const title = `${icon} ${paint("SIDE CHAT", BOLD)}${sideLabel}  ${paint("/sidechat", CYAN)}`;
		return fit(`${title}  ${paint(view.status, DIM)}`, width);
	}
	if (!view.busy && open && view.sideChat.focus === "sidechat") {
		const title = paint("SIDE CHAT", BOLD + STEEL);
		const controls = [
			" · parallel read-only (main: idle) · Ctrl+O main · Esc back · /sidechat close",
			" · read-only (main: idle) · Ctrl+O main · Esc back",
			" · Ctrl+O main · Esc back",
			" · Ctrl+O",
		].find((hint) => visibleWidth(title) + visibleWidth(hint) <= width);
		return fit(title + paint(controls ?? "", DIM), width);
	}
	if (!view.busy || view.accountPending) {
		const label = view.contextLabel;
		if (label && !view.accountPending && visibleWidth(view.status) + visibleWidth(label) + 5 <= width)
			return fit(paint(view.status, DIM), width - visibleWidth(label) - 2) + paint("◫ ", STEEL) + paint(label, GRAY);
		return fit(paint(view.status, DIM), width);
	}
	if (view.interrupted) return fit(paint("Stopping…", BOLD + AMBER), width);
	const tool = toolText(view.activity()?.name ?? "");
	const phase = view.autoImprove?.phase === "review" ? "Reviewing the last delivery" : activityLabel(view, tool);
	const elapsed = duration(view.elapsedMs(now));
	const room = Math.max(1, width - visibleWidth(elapsed) - 5);
	const label = tool && room < visibleWidth(phase) ? tool : phase;
	const title = truncateToWidth(label, room, "…");
	const live = `${spinner(view, now)} ${paint(title, BOLD)} ${paint(`· ${elapsed}`, GRAY)}`;
	const parts: string[] = [];
	if (view.verbose) {
		const { calls, edits, errors, retries, updatedAt } = view.progress;
		const quiet = now - updatedAt;
		if (quiet >= 10000) parts.push(`no update for ${duration(quiet)} · Esc stop`);
		if (view.effort) parts.push(`effort ${view.effort}`);
		if (calls) parts.push(`${calls} call${calls === 1 ? "" : "s"}`);
		if (edits) parts.push(`${edits} edit${edits === 1 ? "" : "s"}`);
		if (errors) parts.push(`${errors} failed`);
		if (retries) parts.push(`${retries} retried`);
	}
	if (view.sideChat.open && view.sideChat.focus === "sidechat") parts.push("SIDE CHAT · Ctrl+O main");
	const milestones = view.milestones();
	if (milestones.length) {
		const done = milestones.filter((item) => item.status === "passed").length;
		parts.push(`${bar(done / milestones.length, 5, GREEN)} M ${done}/${milestones.length}`);
	}
	const approaches = view.emptyGate ? [] : view.approaches();
	if (approaches.length) parts.push(`round ${approaches.at(-1)?.title.split(".")[0] ?? "1"}`);
	const running = [...view.workers.values()].filter(
		(worker) => worker.status === "running" || worker.status === "starting",
	);
	if (running.length === 1 && view.emptyGate) {
		if (running[0].turns) parts.push(`turn ${running[0].turns}`);
	} else if (running.length)
		parts.push(
			`${running.length} worker${running.length > 1 ? "s" : ""} · turn ${Math.max(...running.map((worker) => worker.turns))}`,
		);
	const meta = parts.length ? `  ${paint(parts.join(" · "), DIM)}` : "";
	let status = live + meta;
	if (backgroundSide) {
		const side = `  SIDE CHAT${sideLabel}`;
		if (visibleWidth(status) + visibleWidth(side) <= width) status += paint(side, DIM);
	}
	// Leave the action, clock and worker counts untouched. The signal stays
	// anchored to the right when a label or a number changes length.
	const roomForText = width - WIRE_WIDTH - 2;
	if (!view.animate || width < 44 || visibleWidth(status) + 2 > roomForText) return fit(status, width);
	return `${fit(status, roomForText)}${signal(view.elapsedMs(now))}  `;
}

const STATUS_ICON: Record<string, string> = {
	review: paint("◇", STEEL),
	passed: paint("✓", MINT),
	failed: paint("✗", REDSTONE),
	running: paint("◐", AMBER),
	planned: paint("○", DIM),
	pruned: paint("✗", DIM),
	abandoned: paint("·", DIM),
};

/** Milestones with a progress bar, then the approaches tried, newest last. */
export function renderStrategy(view: MissionView, width: number): string[] {
	const lines: string[] = [];
	const root = view.strategy.nodes[view.strategy.rootId];
	if (!root) return [paint("PLAN", BOLD), paint("  (no plan yet)", DIM)].map((line) => fit(line, width));
	const milestones = view.milestones();
	if (milestones.length) {
		const done = milestones.filter((item) => item.status === "passed").length;
		lines.push(
			`${paint("MILESTONES", BOLD + STEEL)} ${bar(done / milestones.length, 6, GREEN)} ${done}/${milestones.length}`,
		);
		for (const item of milestones) lines.push(`  ${STATUS_ICON[item.status] ?? "○"} ${item.title}`);
	}
	const approaches = view.approaches();
	lines.push(paint(`APPROACHES${approaches.length ? ` (${approaches.length})` : ""}`, BOLD));
	if (!approaches.length) lines.push(paint("  (planning…)", DIM));
	// Show the latest attempts when there are many; the count says how many came before.
	const shown = approaches.slice(-6);
	if (approaches.length > shown.length) lines.push(paint(`  … ${approaches.length - shown.length} earlier`, DIM));
	for (const item of shown) lines.push(`  ${STATUS_ICON[item.status] ?? "·"} ${item.title}`);
	return lines.map((line) => fit(line, width));
}

/** The gate panel: every check with status, holdout locked. */
export function renderGate(view: MissionView, width: number): string[] {
	const passed = view.gate.filter((row) => row.status === "passed").length;
	if (!view.gate.length) return [fit(paint("No automated checks recorded.", DIM), width)];
	const lines = [paint(`GATE ${passed}/${view.gate.length}`, BOLD + STEEL)];
	for (const row of view.gate.slice(0, 14)) {
		const label = row.holdout ? `${row.name} ${paint("▣ holdout", STEEL)}` : row.name;
		const time = row.durationMs !== undefined ? paint(` ${(row.durationMs / 1000).toFixed(1)}s`, DIM) : "";
		if (row.status === "passed") lines.push(`  ${paint("✓", MINT)} ${label}${time}`);
		else if (row.status === "failed") lines.push(`  ${paint("✗", REDSTONE)} ${label}${time}`);
		else if (row.status === "error") lines.push(`  ${paint("!", AMBER)} ${label}${time}`);
		else lines.push(`  ${paint("·", DIM)} ${label}`);
	}
	if (view.gate.length > 14) lines.push(paint(`  +${view.gate.length - 14} more`, DIM));
	if (view.gate.some((row) => row.holdout && row.status === "not_run"))
		lines.push(paint("  ▣ holdout runs only at verification", DIM));
	else if (view.gate.length > 0 && !view.gate.some((row) => row.holdout))
		lines.push(paint("  no holdout checks", DIM));
	return lines.map((line) => fit(line, width));
}

const markdownCache = new WeakMap<ConversationLine, { markdown: Markdown; text: string }>();

function renderMarkdown(line: ConversationLine, width: number): string[] {
	let cached = markdownCache.get(line);
	if (!cached) {
		cached = { markdown: new Markdown(line.text, 0, 0, MARKDOWN_THEME), text: line.text };
		markdownCache.set(line, cached);
	} else if (cached.text !== line.text) {
		cached.markdown.setText(line.text);
		cached.text = line.text;
	}
	return cached.markdown.render(Math.max(10, width));
}

const WORKER_COLORS = [CYAN, MAGENTA, YELLOW, BLUE, GREEN];

/** A colored `w2` badge when several workers share the transcript. */
function badge(view: MissionView, line: ConversationLine): string {
	if (view.workers.size < 2) return "";
	const index = view.workerIndex(line.workerId);
	return index ? `${paint(`w${index}`, WORKER_COLORS[(index - 1) % WORKER_COLORS.length] ?? CYAN)} ` : "";
}

/** Renders one transcript entry. */
function renderLine(view: MissionView, line: ConversationLine, width: number, now: number, limit: number): string[] {
	switch (line.kind) {
		case "user": {
			const rows = wrap(line.text, width - 4);
			const start = Math.max(0, rows.length - limit);
			const visible = [""];
			for (let index = start; index < rows.length; index++) {
				visible.push(`${paint(" ▌", REDSTONE)} ${index === 0 ? paint(rows[index], BOLD) : rows[index]}`);
			}
			visible.push("");
			return visible;
		}
		case "text":
			return line.text.trim().length === 0
				? []
				: [
						...renderMarkdown(line, width - 2 - (badge(view, line) ? 3 : 0)).map(
							(row, index) =>
								`${index === 0 ? paint("◆ ", REDSTONE) : "  "}${index === 0 ? badge(view, line) : badge(view, line) ? "   " : ""}${row}`,
						),
						"",
					];
		case "tool": {
			const card = line.card;
			if (!view.verbose && view.proof?.review && card?.name === "finish" && card.status === "ok") return [];
			return card ? renderToolCard(card, width, badge(view, line), view.verbose, now) : [toolText(line.text)];
		}
		case "advisor": {
			const color = line.tag === "blocker" ? REDSTONE : line.tag === "concern" ? AMBER : STEEL;
			return wrap(`${line.tag}: ${line.text}`, width - 4).map((row, index) =>
				paint(`${index === 0 ? "  ✦ " : "    "}${row}`, color),
			);
		}
		case "verification": {
			const passed = line.text.startsWith("PASSED");
			const color = passed ? MINT : REDSTONE;
			return ["", paint(`  ${passed ? "✓" : "✗"} verification · ${line.text}`, `${BOLD}${color}`), ""];
		}
		default: {
			const warn = /^(warning|error): /.test(line.text);
			return wrap(line.text, width - 4).map((row, index) =>
				paint(`${index === 0 ? (warn ? "  ! " : "  · ") : "    "}${row}`, warn ? YELLOW : GRAY),
			);
		}
	}
}

/** Compact live checklist bar whenever the agent updates its `todo` tool. */
export function renderTasksStrip(view: MissionView, width: number): string[] {
	if (view.todos.length === 0) return [];
	const done = view.todos.filter((item) => item.status === "completed").length;
	const active = view.todos.find((item) => item.status === "in_progress");
	const next = view.todos.find((item) => item.status === "pending");
	const summary = active
		? `${paint("▸", AMBER)} ${active.text}`
		: next
			? `${paint("○", DIM)} ${next.text}`
			: paint("✓ all tasks done", MINT);
	return wrap(
		`${paint("TASKS", BOLD + STEEL)} ${bar(done / view.todos.length, 5, GREEN)} ${done}/${view.todos.length}  ${summary}`,
		width,
	).map((line) => fit(line, width));
}

/** Compact full-width Mission HUD: milestones, tasks, approaches, and gate checks without splitting the screen. */
export function renderMissionHud(view: MissionView, width: number): string[] {
	const lines: string[] = [];
	const milestones = view.milestones();
	const approaches = view.emptyGate ? [] : view.approaches();
	if (milestones.length > 0) {
		const done = milestones.filter((item) => item.status === "passed").length;
		const items = milestones
			.slice(0, 6)
			.map((item) => `${STATUS_ICON[item.status] ?? "○"} ${item.title}`)
			.join("  ");
		lines.push(
			...wrap(
				`${paint("MILESTONES", BOLD + STEEL)} ${bar(done / milestones.length, 5, GREEN)} ${done}/${milestones.length}  ${items}`,
				width,
			),
		);
	}
	if (view.todos.length > 0) lines.push(...renderTasksStrip(view, width));
	if (approaches.length > 0) {
		const shown = approaches.slice(-4);
		const items = shown.map((item) => `${STATUS_ICON[item.status] ?? "·"} ${item.title}`).join("  ");
		const prefix = approaches.length > shown.length ? `+${approaches.length - shown.length} ` : "";
		lines.push(...wrap(`${paint(`APPROACHES (${approaches.length})`, BOLD)} ${prefix}${items}`, width));
	}
	if (view.gate.length > 0) {
		const passed = view.gate.filter((row) => row.status === "passed").length;
		const checks = view.gate
			.slice(0, 8)
			.map((row) => {
				const icon =
					row.status === "passed"
						? paint("✓", MINT)
						: row.status === "failed"
							? paint("✗", REDSTONE)
							: row.status === "error"
								? paint("!", AMBER)
								: paint("·", DIM);
				const lock = row.holdout ? ` ${paint("▣ holdout", STEEL)}` : "";
				const time = row.durationMs !== undefined ? paint(` ${(row.durationMs / 1000).toFixed(1)}s`, DIM) : "";
				return `${icon} ${row.name}${lock}${time}`;
			})
			.join("  ");
		const more = view.gate.length > 8 ? paint(` +${view.gate.length - 8}`, DIM) : "";
		lines.push(...wrap(`${paint(`GATE ${passed}/${view.gate.length}`, BOLD + STEEL)}  ${checks}${more}`, width));
	}
	if (lines.length > 0) lines.push(paint("─".repeat(width), GRAY));
	return lines.map((line) => fit(line, width));
}

/** The conversation and tool cards, newest at the bottom, clipped to `height`, scrolled by `view.scroll`. */
export function renderConversation(view: MissionView, width: number, height: number, now = Date.now()): string[] {
	if (view.conversation.length === 0) {
		if (view.accountPending || view.pickerOpen) return [];
		const welcome = renderWelcome(view, width, height);
		const pad = Math.max(0, Math.floor((height - welcome.length) / 2));
		return [...Array(pad).fill(""), ...welcome, ...Array(height - pad - welcome.length).fill("")].map((line) =>
			fit(line, width),
		);
	}
	// Collect only the requested window from the bottom. Passing every row
	// of a large paste to unshift as a separate argument can overflow the stack.
	const tail: string[] = [];
	const want = height + view.scroll;
	let trimGap = !!view.proof?.review;
	for (const line of view.newestFirst()) {
		if (tail.length >= want) break;
		const block = renderLine(view, line, width, now, want - tail.length);
		for (let i = block.length - 1; i >= 0 && tail.length < want; i--) {
			if (trimGap) {
				trimGap = false;
				if (block[i] === "") continue;
			}
			tail.push(block[i]);
		}
	}
	view.scroll = Math.min(view.scroll, Math.max(0, tail.length - height));
	const page = tail.slice(view.scroll).reverse();
	if (view.scroll > 0)
		page[page.length - 1] = paint(
			`  ↓ ${view.scroll} more line${view.scroll === 1 ? "" : "s"} below · PgDn / End to follow`,
			`${BOLD}${YELLOW}`,
		);
	return page.map((line) => fit(line, width));
}

/** Footer: ledger counts (is this grounded?) on the left, access mode and key hints on the right. */
export function renderLedger(view: MissionView, width: number): string {
	const access = view.access
		? ` ${paint(view.access, view.accessWarning || view.access.includes("allow-all") ? YELLOW : GREEN)}  `
		: "";
	const remaining = width - visibleWidth(access);
	if (view.question || view.accountPending || view.pickerOpen) {
		const hint = view.question
			? " Enter submit    Esc cancel"
			: view.pickerOpen
				? remaining >= 45
					? " Type to search    Ctrl+U clear    Esc cancel"
					: " Type to search  Esc cancel"
				: " Waiting for provider    Esc cancel";
		return fit(access + paint(hint, DIM), width);
	}
	if (view.panel) {
		const canStop = (view.busy && !view.interrupted) || view.sideChat.busy;
		const hint = canStop && remaining >= 37 ? " Esc close panel  Ctrl+C ×4 quit" : " Esc close panel";
		return fit(access + paint(hint, DIM), width);
	}
	if (view.busy && view.interrupted && view.sideChat.focus === "main") {
		return fit(
			access + paint(remaining >= 32 ? " Enter to send when idle   /quit" : " Enter to send when idle", YELLOW),
			width,
		);
	}
	if (!view.busy && !view.sideChat.open && !view.proof && !view.ledger.total && !view.workers.size) {
		const hint =
			remaining >= 71
				? " Enter send   / commands   Ctrl+P menu   Ctrl+R history   Ctrl+K clear"
				: remaining >= 40
					? " / commands  Ctrl+P menu  Ctrl+R history"
					: remaining >= 24
						? " / commands    Ctrl+P"
						: " / commands";
		return fit(access + paint(hint, DIM), width);
	}
	const risks =
		view.ledger.risks > 0 ? paint(`risks ${view.ledger.risks}`, YELLOW) : paint(`risks ${view.ledger.risks}`, DIM);
	const parts = [
		paint(`facts ${view.ledger.byKind.fact}`, DIM),
		paint(`evidence ${view.ledger.byKind.evidence}`, DIM),
		paint(`hyp ${view.ledger.openHypotheses}`, DIM),
		risks,
	];
	const next = view.budgetAction ? paint(` · next: ${view.budgetAction.action}`, DIM) : "";
	const session = view.sessionLabel ? `${paint(view.sessionLabel, CYAN)} ${DIM}·${RESET} ` : "";
	const keys =
		view.sideChat.open && view.sideChat.focus === "sidechat"
			? "sidechat focused · Ctrl+O main · /sidechat close"
			: view.busy
				? `type to steer · Esc interrupt · ${view.sideChat.open ? "Ctrl+O sidechat" : "/sidechat · Ctrl+K clear"}`
				: `Ctrl+R history · Ctrl+P commands · ${view.sideChat.open ? "Ctrl+O sidechat" : "/sidechat"}`;
	const shortKey =
		view.sideChat.focus === "sidechat" ? "Ctrl+O main" : view.busy ? "Esc interrupt" : "Ctrl+P commands";
	const right = paint(remaining >= 105 || (view.layout === "chat" && remaining >= 66) ? keys : shortKey, DIM);
	const leftWidth = remaining - visibleWidth(right) - 2;
	const ledger = paint("LEDGER ", DIM);
	const candidates =
		view.layout === "chat"
			? [session]
			: [
					`${session}${ledger}${parts.join(paint(" · ", DIM))}${next}`,
					`${session}${ledger}${parts[1]} · ${risks}`,
					`${ledger}${parts[1]}`,
					ledger,
				];
	const left = candidates.find((item) => visibleWidth(item) <= leftWidth) ?? "";
	return fit(`${access}${leftWidth > 0 ? `${fit(left, leftWidth)}  ` : ""}${right}`, width);
}

/** The ledger pane, when expanded. */
export function renderLedgerPane(view: MissionView, width: number): string[] {
	const lines = [paint("LEDGER (latest)", BOLD)];
	if (view.recentLedger.length === 0) lines.push(paint("  (empty)", DIM));
	for (const entry of view.recentLedger.slice(-10)) lines.push(`  ${entry}`);
	return lines.map((line) => fit(line, width));
}

/** The agent hub, when expanded. */
export function renderAgents(view: MissionView, width: number): string[] {
	const lines = [paint("AGENTS", BOLD)];
	if (view.workers.size === 0) lines.push(paint("  (none)", DIM));
	for (const worker of view.workers.values()) {
		const icon =
			STATUS_ICON[worker.status] ?? (worker.status === "crashed" ? paint("✗", REDSTONE) : paint("◐", YELLOW));
		lines.push(`  ${icon} ${worker.id.slice(0, 10)} ${worker.status} · ${worker.turns} turns`);
	}
	return lines.map((line) => fit(line, width));
}

/** The plain input line, for surfaces without pi-tui's Editor (tests, dumb terminals). */
export function renderInput(view: MissionView, width: number): string {
	const prompt = paint(view.question ? "? " : "> ", BOLD);
	const hint = paint(" [Enter] send  [Esc] interrupt  [Ctrl+K] clear  [Ctrl+L] ledger", DIM);
	const room = Math.max(8, width - visibleWidth(hint));
	return `${fit(`${prompt}${view.steering}`, room)}${hint}`;
}

/** The proof of work, as the last screen of a mission. */
export function renderProof(view: MissionView, width: number, inline = false): string[] {
	if (!view.proof) return [];
	const proof = view.proof;
	const stateColor = proof.review
		? CYAN
		: proof.finalState === "passed"
			? GREEN
			: proof.finalState === "partial"
				? YELLOW
				: RED;
	const title = proof.review ? resultLabel(proof) : `PROOF OF WORK — ${resultLabel(proof)}`;
	const lines = [paint(title, `${BOLD}${stateColor}`)];
	if (proof.review) {
		// The transcript carries the full answer. Include it again only inside the standalone /proof panel.
		if (!inline) lines.push(proof.review.summary);
		lines.push(...reviewDetails(proof.review), proof.summary);
	} else {
		lines.push(
			proof.summary,
			...partialDetails(proof, inline ? 3 : Infinity),
			`diff: ${proof.diffStat.files} file${proof.diffStat.files === 1 ? "" : "s"}, ${paint(`+${proof.diffStat.additions}`, GREEN)} ${paint(`-${proof.diffStat.deletions}`, RED)}    cost: ${money(proof.cost.usd)} · ${proof.cost.tokens} tokens · ${duration(proof.cost.wallClockMs)}`,
		);
	}
	if (proof.gate && (proof.gate.visible.length || proof.gate.holdout.length)) {
		lines.push(
			`gate: ${proof.gate.visible.filter((run) => run.status === "passed").length}/${proof.gate.visible.length} visible, ${proof.gate.holdout.filter((run) => run.status === "passed").length}/${proof.gate.holdout.length} holdout · tree ${proof.gate.treeHash.slice(0, 12)}`,
		);
		for (const run of proof.gate.visible.filter((item) => item.status !== "passed"))
			lines.push(paint(`  ✗ ${run.name}: ${run.failureReason ?? run.status}`, RED));
	}
	if (proof.unverified.length > 0)
		lines.push(paint("unverified:", YELLOW), ...proof.unverified.map((item) => `- ${item}`));
	if (proof.risks.length > 0) lines.push(paint("risks:", YELLOW), ...proof.risks.map((item) => `- ${item}`));
	if (proof.checkpoints.length > 0)
		lines.push(paint("branches kept:", DIM), ...proof.checkpoints.map((item) => `- ${item.label}`));
	const inner = Math.max(10, width - 4);
	const frame = stateColor;
	return [
		paint(`╭${"─".repeat(width - 2)}╮`, frame),
		...lines
			.flatMap((line) => wrap(line, inner))
			.map((line) => `${paint("│", frame)} ${fit(line, inner)} ${paint("│", frame)}`),
		paint(`╰${"─".repeat(width - 2)}╯`, frame),
	].map((line) => fit(line, width));
}

export interface RenderOptions {
	/** Include the plain input line (false when pi-tui's Editor renders below). */
	input?: boolean;
	now?: number;
}

const sideChatCache = new WeakMap<object, { markdown: Markdown; text: string }>();

function renderSideChatMarkdown(entry: { text: string }, width: number): string[] {
	let cached = sideChatCache.get(entry);
	if (!cached) {
		cached = { markdown: new Markdown(entry.text, 0, 0, MARKDOWN_THEME), text: entry.text };
		sideChatCache.set(entry, cached);
	} else if (cached.text !== entry.text) {
		cached.markdown.setText(entry.text);
		cached.text = entry.text;
	}
	return cached.markdown.render(Math.max(10, width));
}

/** Renders the parallel read-only Side Chat pane, newest messages at the bottom. */
export function renderSideChat(view: MissionView, width: number, height: number, now = Date.now()): string[] {
	const focused = view.sideChat.focus === "sidechat";
	const spin = view.sideChat.busy ? `${spinner(view, now, view.sideChat.startedAt)} ` : "";
	const clock = sideTime(view, now);
	const titleLeft = `${spin}${paint("SIDE CHAT", `${BOLD}${focused ? STEEL : GRAY}`)}${focused ? paint(" ●", MINT) : ""}${clock ? paint(clock, GRAY) : ""}`;
	const divider = paint("─".repeat(Math.max(1, width)), focused ? STEEL : GRAY);
	const bodyHeight = Math.max(1, height - 2);
	const content: string[] = [];
	if (view.sideChat.messages.length === 0) {
		content.push(
			"",
			...wrap(
				"Ask anything about the active task without interrupting or steering workers.",
				Math.max(12, width - 2),
			).map((row) => paint(` ${row}`, DIM)),
			"",
			...wrap("Examples: Why is worker 1 stuck? Summarize the diff so far.", Math.max(12, width - 2)).map((row) =>
				paint(` ${row}`, GRAY),
			),
		);
	} else {
		for (const entry of view.sideChat.messages) {
			if (entry.role === "user") {
				const rows = wrap(entry.text, Math.max(10, width - 3));
				const start = Math.max(0, rows.length - bodyHeight - (view.sideChat.scroll ?? 0));
				for (let index = start; index < rows.length; index++) {
					const row = rows[index];
					content.push(index === 0 ? `${paint("›", REDSTONE)} ${paint(row, BOLD)}` : `  ${row}`);
				}
			} else if (entry.role === "notice") {
				for (const row of wrap(entry.text, Math.max(10, width - 2))) content.push(paint(`· ${row}`, YELLOW));
			} else {
				for (const row of renderSideChatMarkdown(entry, Math.max(12, width - 2))) content.push(` ${row}`);
				content.push("");
			}
		}
	}
	if (view.sideChat.busy) content.push(paint(" · Waiting for a reply…", DIM));
	if (content.at(-1) === "") content.pop();
	const scroll = Math.min(view.sideChat.scroll ?? 0, Math.max(0, content.length - bodyHeight));
	view.sideChat.pageSize = bodyHeight;
	view.sideChat.scroll = scroll;
	const end = content.length - scroll;
	const visible = content.slice(Math.max(0, end - bodyHeight), end);
	while (visible.length < bodyHeight) visible.push("");
	const longHint = "PgUp/PgDn · Ctrl+O · /sidechat close";
	const hint = scroll
		? `↓ ${scroll} · End`
		: width > visibleWidth(titleLeft) + visibleWidth(longHint)
			? longHint
			: "PgUp · Ctrl+O";
	const titleWidth = Math.max(visibleWidth(titleLeft), width - visibleWidth(hint) - 1);
	const titleRow = `${fit(titleLeft, titleWidth)} ${paint(hint, DIM)}`;
	return [titleRow, divider, ...visible].slice(0, height).map((line) => fit(line, width));
}

// Static panels may contain hundreds of lines. Reflow only on resize or content change.
const panelRows = new WeakMap<string[], { width: number; rows: string[] }>();

function reflowPanel(lines: string[], width: number): string[] {
	const cached = panelRows.get(lines);
	if (cached?.width === width) return cached.rows;
	const rows = lines.flatMap((line) => wrap(line, width));
	panelRows.set(lines, { width, rows });
	return rows;
}

function renderMainBody(view: MissionView, width: number, bodyHeight: number, now?: number): string[] {
	const body: string[] = [];
	if (view.pickerOpen && (view.accountPending || !view.conversation.length)) return Array(bodyHeight).fill("");
	if (view.panel) {
		if (view.panel.live) Object.assign(view.panel, livePanel(view, view.panel.live));
		const { title, offset, progress, toolsQuery } = view.panel;
		if (progress) view.panel.lines = progressPanel(view, width);
		if (toolsQuery !== undefined) {
			const second = view.activity() ? Math.floor((now ?? Date.now()) / 1000) : undefined;
			if (view.panel.toolsWidth !== width || view.panel.toolsSecond !== second) {
				view.panel.lines = toolDetails(view, toolsQuery, width, now);
				view.panel.toolsWidth = width;
				view.panel.toolsSecond = second;
			}
		}
		const lines = progress || toolsQuery !== undefined ? view.panel.lines : reflowPanel(view.panel.lines, width);
		const pageSize = bodyHeight - 2;
		// Keyboard navigation needs the displayed rows, including split and short layouts.
		view.panel.viewport = { pageSize, last: Math.max(0, lines.length - pageSize) };
		const from = Math.max(0, Math.min(offset, view.panel.viewport.last));
		view.panel.offset = from;
		const page = lines.slice(from, from + pageSize);
		body.push(paint(title, BOLD), ...page);
		while (body.length < bodyHeight - 1) body.push("");
		body.push(
			paint(
				`${page.length ? `${from + 1}–${from + page.length}/${lines.length}` : "0 entries"} · ↑/↓ PgUp/PgDn · Esc closes`,
				DIM,
			),
		);
	} else {
		const isWelcome =
			view.conversation.length === 0 &&
			!view.busy &&
			!view.strategy.nodes[view.strategy.rootId] &&
			view.gate.length === 0 &&
			!view.proof;
		if (isWelcome) {
			body.push(...renderConversation(view, width, bodyHeight));
		} else {
			const top: string[] = [];
			if (view.layout === "mission") {
				const hud = renderMissionHud(view, width);
				// Only reserve at most ~45% of body height for the HUD so the transcript stays spacious.
				const maxHud = view.proof?.review && bodyHeight < 10 ? 0 : Math.max(2, Math.floor(bodyHeight * 0.45));
				top.push(...hud.slice(0, maxHud));
				if (view.expanded === "agents")
					top.push(...renderAgents(view, width).slice(0, 6), paint("─".repeat(width), GRAY));
				else if (view.expanded === "ledger")
					top.push(...renderLedgerPane(view, width).slice(0, 6), paint("─".repeat(width), GRAY));
				else if (view.expanded === "sidebar")
					top.push(
						...renderStrategy(view, width).slice(0, 6),
						...renderGate(view, width).slice(0, 6),
						paint("─".repeat(width), GRAY),
					);
			} else if (view.todos.length > 0) {
				top.push(...renderTasksStrip(view, width), paint("─".repeat(width), GRAY));
			}
			let proofLines = view.proof && view.layout === "mission" && !view.scroll ? renderProof(view, width, true) : [];
			if (view.proof && proofLines.length > bodyHeight - top.length - 5) {
				const state = resultLabel(view.proof);
				// The status row already links to /proof. Preserve the answer when space runs out.
				proofLines = view.proof.review
					? []
					: [paint(`PROOF OF WORK — ${state} · /proof for details`, state === "PASSED" ? GREEN : YELLOW)];
			}
			const convHeight = Math.max(2, bodyHeight - top.length - proofLines.length);
			const conversation = renderConversation(view, width, convHeight, now);
			body.push(...top, ...conversation, ...proofLines);
		}
	}
	while (body.length < bodyHeight) body.unshift("");
	return body.slice(-bodyHeight);
}

/** The whole screen: header, status, main HUD + transcript (or split with Side Chat), ledger strip and (optionally) input. */
export function renderMission(view: MissionView, width: number, height: number, options: RenderOptions = {}): string[] {
	const withInput = options.input !== false;
	const header = renderHeader(view, width);
	const live = view.busy && !view.accountPending && !view.question && !view.interrupted && !view.interruptHint;
	const hint = live ? progressHint(view, width) : "";
	const status = renderStatus(view, width - visibleWidth(hint), options.now) + hint;
	const detail = live && height >= 9 ? [progressDetail(view, width, options.now)] : [];
	const chrome = 3 + detail.length + (withInput ? 1 : 0);
	const bodyHeight = Math.max(3, height - chrome);
	let body: string[];
	if (!view.sideChat.open) {
		body = renderMainBody(view, width, bodyHeight, options.now);
	} else if (width >= 90 && !view.panel) {
		const leftWidth = Math.max(40, Math.floor(width * 0.58));
		const rightWidth = Math.max(24, width - leftWidth - 1);
		const leftLines = renderMainBody(view, leftWidth, bodyHeight, options.now);
		const rightLines = renderSideChat(view, rightWidth, bodyHeight, options.now);
		const sep = paint("│", view.sideChat.focus === "sidechat" ? CYAN : GRAY);
		body = Array.from(
			{ length: bodyHeight },
			(_, i) => `${fit(leftLines[i] ?? "", leftWidth)}${sep}${fit(rightLines[i] ?? "", rightWidth)}`,
		);
	} else {
		const mainHeight = Math.max(3, Math.floor(bodyHeight * 0.55));
		const sideHeight = Math.max(3, bodyHeight - mainHeight);
		body = [
			...renderMainBody(view, width, mainHeight, options.now),
			...renderSideChat(view, width, sideHeight, options.now),
		];
	}
	const lines = [header, status, ...detail, ...body.slice(-bodyHeight), renderLedger(view, width)];
	if (withInput) lines.push(renderInput(view, width));
	return lines.map((line) => fit(line, width));
}

/** A pi-tui component that renders the cockpit for a fixed height source. */
export class MissionControl {
	readonly view: MissionView;
	onSteer?: (text: string) => void;
	onInterrupt?: () => void;
	/** Rows available to the cockpit; the app wires this to the terminal size. */
	rows: () => number = () => 30;
	/** Whether the cockpit renders its own input line. */
	input = true;

	constructor(view = new MissionView()) {
		this.view = view;
	}

	render(width: number, height = this.rows()): string[] {
		return renderMission(this.view, width, height, { input: this.input });
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const action = this.view.handleInput(data);
		if (action === "submit") {
			const text = this.view.submitSteering();
			if (text) this.onSteer?.(text);
		} else if (action === "interrupt") {
			this.view.interrupted = true;
			this.onInterrupt?.();
		} else if (action === "toggle-ledger") {
			this.view.expanded = this.view.expanded === "ledger" ? "none" : "ledger";
		}
	}
}
