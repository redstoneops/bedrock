// Snapshot a small status panel from current observations whenever the screen changes.
import { activityLabel } from "./activity.ts";
import { toolText } from "./tool-cards.ts";
import type { GateRow, MissionView } from "./view.ts";

export type LivePanel = "checks" | "status" | "cost" | "tasks";

function checkLine(row: GateRow, pending: boolean): string {
	const state = pending && row.status === "not_run" ? "pending" : row.status;
	const duration = row.durationMs === undefined ? "" : ` · ${row.durationMs} ms`;
	return `[${state}] ${row.holdout ? "holdout" : toolText(row.name)}${duration}`;
}

export function livePanel(view: MissionView, name: LivePanel): { title: string; lines: string[] } {
	switch (name) {
		case "checks":
			return {
				title: "VERIFICATION CHECKS",
				lines: view.gate.length
					? [
							...view.gate.map((row) => checkLine(row, view.busy && view.awaitingChecks)),
							...(view.previousChecks
								? ["", "PREVIOUS REPORT", ...view.previousChecks.map((row) => checkLine(row, false))]
								: []),
						]
					: ["No automated checks recorded."],
			};
		case "status":
			if (view.layout === "chat") {
				const latest = view.conversation.findLast((line) => line.kind === "user");
				const activity = view.interrupted
					? "Stopping"
					: view.question
						? "Waiting for a reply"
						: view.accountPending
							? "Connecting provider"
							: activityLabel(view, toolText(view.activity()?.name ?? ""));
				return {
					title: "SESSION STATUS",
					lines: [
						"Mode: quick (no gate)",
						`Access: ${view.access ?? "unknown"}`,
						`State: ${view.busy ? `busy · ${activity}` : "idle"}`,
						`Model: ${toolText(view.model || "auto")}`,
						...(view.sessionLabel ? [`Session: ${toolText(view.sessionLabel)}`] : []),
						...(latest ? [`Latest input: ${toolText(latest.text)}`] : []),
					],
				};
			}
			return {
				title: "SESSION STATUS",
				lines: [
					`Mode: ${view.proof?.review ? "mission (for review)" : "mission"}`,
					`Access: ${view.access ?? "unknown"}`,
					`State: ${view.busy ? "busy" : "idle"} · ${view.phase}`,
					`Goal: ${view.goal || "not set"}`,
					`Workspace: ${view.workspace || "not reported"}`,
					`Workers observed: ${view.workers.size}`,
				],
			};
		case "cost":
			return {
				title: "COST ESTIMATE",
				lines: [
					`Estimated spend: $${view.costUsd.toFixed(4)}`,
					`Mission budget: ${view.budgetUsd === undefined ? "not set" : `$${view.budgetUsd.toFixed(2)}`}`,
					"Provider billing and subscription limits may differ.",
				],
			};
		case "tasks": {
			const items = view.todos;
			const done = items.filter((item) => item.status === "completed").length;
			const icons = { completed: "✓", in_progress: "▸", cancelled: "×", pending: "○" };
			return {
				title: `TASKS CHECKLIST (${done}/${items.length})`,
				lines: items.length
					? items.map((item, index) => `${icons[item.status]} ${index + 1}. ${item.text} [${item.status}]`)
					: ["No task checklist items recorded yet."],
			};
		}
	}
}
