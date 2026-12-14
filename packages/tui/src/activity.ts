// Public activity labels shared by the status row and /status.
import { AMBER, GRAY, paint, REDSTONE } from "./style.ts";
import type { MissionView } from "./view.ts";

const MODEL_LABEL = {
	coding: "Composing code",
	waiting: "Thinking",
	thinking: "Thinking",
	responding: "Responding",
	retrying: "Retrying",
};

const PHASE_LABEL: Record<MissionView["phase"], string> = {
	bootstrap: "Thinking",
	scout: "Inspecting project",
	gate: "Preparing checks",
	plan: "Planning",
	execute: "Thinking",
	verify: "Checking",
	select: "Comparing results",
	refine: "Refining",
	reflect: "Reviewing",
	done: "Finishing",
};

export function activityLabel(view: MissionView, tool: string): string {
	return tool ? `Running ${tool}` : view.modelActivity ? MODEL_LABEL[view.modelActivity] : PHASE_LABEL[view.phase];
}

// Both indicators use the same clock. Skipped ticks never queue up animations.
export const FRAME_MS = 125;
const SPINNER = ["◐", "◓", "◑", "◒"];

export function spinner(view: MissionView, now: number, start = view.startedAt): string {
	const frame = Math.floor(Math.max(0, now - start) / FRAME_MS);
	return paint(view.animate ? SPINNER[frame % SPINNER.length] : "●", REDSTONE);
}

// The signal travels in both directions, so it cannot fill like a progress bar.
const cells = 11;
const wire = Array.from({ length: cells }, (_, position) => {
	const left = "─".repeat(Math.max(0, position - 1));
	const right = "─".repeat(Math.max(0, cells - 2 - position));
	const edge = paint("▪", REDSTONE);
	const glow = paint("━", REDSTONE);
	return [
		edge,
		left && paint(left, GRAY),
		position ? glow : "",
		paint("◆", AMBER),
		position < cells - 1 ? glow : "",
		right && paint(right, GRAY),
		edge,
	].join("");
});
export const WIRE_WIDTH = wire.length + 2;

export function signal(elapsed: number): string {
	const period = 2 * (wire.length - 1);
	const frame = Math.floor(elapsed / FRAME_MS) % period;
	return wire[Math.min(frame, period - frame)];
}
