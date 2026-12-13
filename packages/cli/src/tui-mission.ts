// Mission-specific commands inspect the same strategy events the cockpit draws.

import { scout } from "@bedrock/core";
import { detectChecks } from "@bedrock/gate";
import { type MissionApp, renderProof, wrap } from "@bedrock/tui";

interface MissionCommandOptions {
	workspace: string;
	proof?: string;
	strictGate?: boolean;
	checks?: string[];
	start?: (goal: string, cheeringGoal: boolean) => void;
}

export function missionCommand(
	app: MissionApp,
	command: string,
	args: string,
	options: MissionCommandOptions,
): boolean {
	switch (command) {
		case "cheering-goal":
		case "goal":
			if (!options.start)
				app.note(`/${command} is available in Mission Control. Quick mode has no verification gate.`);
			else if (app.view.busy) app.note("A mission or account action is running; send plain text to steer a mission");
			else if (!args) app.note(`Usage: /${command} <task>`);
			else options.start(args, command === "cheering-goal");
			return true;
		case "plan":
			if (args)
				app.showPanel(
					"PLAN PREVIEW · NO MODEL CALLS OR EDITS",
					preview(options, args).flatMap((line) => wrap(line, app.terminal.columns)),
				);
			else {
				const { rootId, nodes, rationale } = app.view.strategy;
				const approaches = Object.values(nodes).filter((node) => node.id !== rootId);
				app.showPanel("MISSION PLAN", [
					app.view.goal ? `Goal: ${app.view.goal}` : "No mission is running.",
					rationale ?? "No strategy recorded yet. Use /plan <goal> for a local preview.",
					...approaches.flatMap((node) => [
						"",
						`[${node.status}] ${node.title}`,
						`  ${node.hypothesis}`,
						...node.risks.map((risk) => `  Risk: ${risk}`),
					]),
				]);
			}
			return true;
		case "proof": {
			const width = app.terminal.columns;
			const lines = options.proof ? wrap(options.proof, width) : [];
			if (app.view.proof) lines.push(...renderProof(app.view, width));
			for (const note of app.view.proof?.coaching ?? []) lines.push(...wrap(`Advisor · ${note}`, width));
			if (lines.length) app.showPanel(app.view.proof?.review ? "MISSION REPORT" : "PROOF OF WORK", lines);
			else app.note("No mission has finished in this session.");
			return true;
		}
		default:
			return false;
	}
}

function preview({ workspace, checks = [], strictGate }: MissionCommandOptions, goal: string): string[] {
	const report = scout({ workspace, probes: "none" });
	const detected = detectChecks(workspace, report);
	const open = !strictGate && !checks.length && detected.every((check) => check.name === "install");
	return [
		`Goal: ${goal}`,
		`Workspace: ${workspace}`,
		"",
		"1. Read the project context and inspect available tools.",
		...(!report.vcs ? ["   This folder has no Git checkout. Edits happen here."] : []),
		...(open
			? [
					"2. Start work directly. No project checks were detected.",
					"3. Return the answer, changed files and any checks run for review.",
				]
			: [
					"2. Work against the following checks.",
					...detected.map(({ name, command }) => `   Detected ${name}: ${command}`),
					...checks.map((command) => `   Requested: ${command}`),
					...(!checks.length && !detected.length ? ["   Strict mode requires independent checks."] : []),
					"3. Verify the result independently and record the evidence.",
				]),
		"",
		"Start from Mission Control with /goal <goal>.",
	];
}
