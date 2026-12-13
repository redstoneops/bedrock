// Public activity labels shared by the status row and /status.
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
