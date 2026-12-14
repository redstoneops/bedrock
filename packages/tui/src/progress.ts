// A compact view of observed work. Keep worker checks separate from the independent verdict.
import type { CheckFeedback } from "@bedrock/protocol";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { BOLD, CYAN, DIM, GRAY, GREEN, paint, RED, YELLOW } from "./style.ts";
import { toolText } from "./tool-cards.ts";
import { type MissionView, resultLabel } from "./view.ts";

function checkLabel(check: CheckFeedback, full = false, compact = false): string {
	const pending = check.status === "recheck";
	const failed = check.status === "failed";
	const symbol = pending ? "□" : failed ? "✗" : "✓";
	const style = pending ? YELLOW : failed ? RED : GREEN;
	const action = pending ? "Recheck" : check.status === "recovered" ? "Recovered" : failed ? "Failed" : "OK";
	if (compact) return paint(`${symbol} ${action}`, style);
	const exit = !pending && check.exitCode !== undefined ? ` · exit ${check.exitCode}` : "";
	const count = full && check.attempt > 1 ? ` · attempt ${check.attempt}` : "";
	return `${paint(`${symbol} ${action}`, style)}  ${toolText(check.command)}${paint(exit + count, DIM)}`;
}

/** Leave the clock and useful activity label intact at the left edge. */
export function progressHint(view: MissionView, width: number): string {
	if (width < 34) return "";
	const hint = paint(" /progress", CYAN);
	const recent = Array.from(view.progress.checks.values()).at(-1);
	if (!recent || width < 44) return hint;
	const check =
		width < 60
			? checkLabel(recent, false, true)
			: truncateToWidth(checkLabel(recent), Math.min(width - 41, Math.floor(width * 0.46)), "…");
	return `  ${check}  ${hint}`;
}

function count(n: number, item: string): string {
	return `${n} ${item}${n === 1 ? "" : "s"}`;
}

function totals(view: MissionView): string {
	const { calls, edits } = view.progress;
	return `${count(calls, "call")} · ${count(edits, "edit")}`;
}

function waiting(view: MissionView, now: number): string {
	if (view.modelActivity === "coding") return "Preparing an edit";
	if (view.modelActivity === "retrying") {
		if (!view.progress.retries) return "Retrying provider request";
		const elapsed = Math.max(0, Math.floor((now - view.progress.retryStartedAt) / 1000));
		return `Provider retry · ${elapsed}s elapsed`;
	}
	if (view.modelActivity === "responding") {
		const reply = view.progress.reply;
		const chars = reply?.displayed ?? reply?.chars;
		return chars ? `Receiving reply · ${count(chars, "char")}` : "Waiting for first text";
	}
	if (view.gate.length && view.phase === "verify") return "Running independent checks";
	if (!view.modelActivity && view.phase !== "execute" && view.layout === "mission") return "Preparing the workspace";
	return "Waiting for the model";
}

/** Only a tool's public target and purpose appear here. Its output belongs in the transcript. */
export function progressDetail(view: MissionView, width: number, now = Date.now()): string {
	const active = view.activity();
	const current =
		view.modelActivity === "responding" || view.modelActivity === "retrying" || view.modelActivity === "coding";
	const last = current ? undefined : view.progress.recent[0];
	const action = active ?? last;
	const quiet = Math.floor((now - view.progress.updatedAt) / 1000);
	const stale = quiet >= 12;
	const suffix = stale
		? paint(`No update for ${quiet}s`, YELLOW)
		: view.progress.calls
			? paint(totals(view), DIM)
			: "";
	const showSuffix = suffix && width >= visibleWidth(suffix) + 19;
	const room = Math.max(4, width - (showSuffix ? visibleWidth(suffix) + 2 : 0));
	const lead = active ? paint("╰ Running  ", CYAN) : last ? paint("╰ Last  ", GRAY) : paint("╰ ", GRAY);
	const why = active?.reason ? paint(` · ${toolText(active.reason)}`, DIM) : "";
	const text = action ? `${toolText(action.label)}${why}` : paint(waiting(view, now), DIM);
	const label = truncateToWidth(lead + text, room, "…");
	if (stale && !showSuffix) return truncateToWidth(suffix, width, "…");
	return showSuffix ? label + " ".repeat(width - visibleWidth(label) - visibleWidth(suffix)) + suffix : label;
}

export function progressPanel(view: MissionView, width: number): string[] {
	const { checks, recent, errors } = view.progress;
	const result = view.proof ? resultLabel(view.proof) : view.busy ? "Working" : "Idle";
	const lines = [
		`${paint(view.layout === "chat" ? "Quick" : "Mission", BOLD)} · ${result}   ${totals(view)} · ${count(errors, "tool error")}`,
	];
	if (view.progress.retries) lines.push(`Provider retries: ${view.progress.retries}`);
	const goal = view.layout === "chat" ? view.conversation.findLast((line) => line.kind === "user")?.text : view.goal;
	if (goal) lines.push(paint(truncateToWidth(toolText(goal).replace(/\s+/g, " "), width, "…"), DIM));
	const section = (name: string) => lines.push("", paint(name, CYAN + BOLD));
	section("WORKER CHECKS");
	if (!checks.size) lines.push(paint("No check results recorded.", DIM));
	for (const check of [...checks.values()].reverse()) lines.push(checkLabel(check, true));
	if (view.gate.length) {
		section("INDEPENDENT CHECKS");
		for (const check of view.gate) {
			const icon =
				check.status === "passed"
					? paint("✓", GREEN)
					: check.status === "failed" || check.status === "error"
						? paint("✗", RED)
						: paint("□", YELLOW);
			lines.push(
				`${icon} ${check.holdout ? "holdout" : toolText(check.name)} · ${check.status === "not_run" && view.awaitingChecks && view.busy ? "pending" : check.status}`,
			);
		}
	} else if (checks.size) lines.push(paint("Command exits only · no independent verdict.", DIM));
	const pending = view.todos.filter((task) => task.status === "pending" || task.status === "in_progress");
	const unresolved = view.proof?.unverified ?? [];
	if (pending.length || unresolved.length) {
		section("OPEN ITEMS");
		for (const task of pending) lines.push(`${task.status === "pending" ? "□" : "›"} ${toolText(task.text)}`);
		for (const item of unresolved) lines.push(`□ ${toolText(item)}`);
	}
	section("RECENT ACTIONS");
	const active = view.activity();
	if (active) lines.push(`${paint("›", CYAN)} ${toolText(active.label)}`);
	if (!active && !recent.length) lines.push(paint("No tool calls yet.", DIM));
	for (const card of recent) {
		const failed = card.status === "error" || (card.exitCode !== undefined && card.exitCode !== 0);
		const icon = failed ? paint("✗", RED) : paint("✓", GREEN);
		const exit = card.exitCode !== undefined ? ` · exit ${card.exitCode}` : "";
		const elapsed = card.durationMs !== undefined ? ` · ${card.durationMs}ms` : "";
		lines.push(`${icon} ${toolText(card.label)}${paint(exit + elapsed, DIM)}`);
	}
	lines.push("", paint(`/tools  Inspect calls${view.layout === "mission" ? "     /proof  Review result" : ""}`, CYAN));
	return lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(4, width)));
}
