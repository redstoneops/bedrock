import type { BedrockConfig } from "@bedrock/protocol";
import { type Sandbox, sandboxBackend } from "@bedrock/sandbox";
import type { MissionApp, SettingRow } from "@bedrock/tui";

interface Options {
	rounds: number;
	setRounds: (value: number) => void;
	config: BedrockConfig;
	sandbox?: Sandbox;
}

/** Existing commands own the access policy and account transitions. Opening the menu is offline. */
export function showSettings(app: MissionApp, options: Options): true {
	const { config, sandbox } = options;
	const backend =
		sandbox?.backend ??
		sandboxBackend(config.permissions, config.isolation === "container" ? config.containerImage : undefined);
	const local = config.permissions === "yolo";
	const network = sandbox?.policy.network ?? config.network;
	const protectedMode = local ? "On" : backend === "none" ? "Policy only" : `On · ${backend}`;
	const rows: SettingRow[] = [
		{
			id: "rounds",
			label: "Auto-improve",
			value: String(options.rounds),
			scope: "User",
			hint: "/auto-improve · 1–100 rounds · default 20",
			range: { min: 1, max: 100 },
		},
		{
			id: "model",
			label: "Model",
			value: app.view.model || "Auto",
			scope: "User",
			hint: "/model · Choose a model for every role.",
		},
		{
			id: "effort",
			label: "Effort",
			value: app.view.effort || "Auto",
			scope: "User",
			hint: "/effort · Choose a reasoning level.",
		},
		{
			id: "verbose",
			label: "Verbose",
			value: app.view.verbose ? "On" : "Off",
			scope: "User",
			hint: "/verbose · Toggle detailed tool output.",
		},
		{
			id: "sandbox",
			label: "Sandbox",
			scope: "Project",
			value: local ? "Off · local" : protectedMode,
			choices: ["Off · local", protectedMode],
			hint: "/sandbox · Off gives full local access.",
		},
		{
			id: "network",
			label: "Shell network",
			scope: "Session",
			value: backend === "none" ? "Unrestricted" : network === "all" ? "On" : "Ask",
			locked: backend === "none",
			choices: ["Ask", "On"],
			hint:
				backend === "none"
					? "Requires OS isolation to restrict access."
					: "/network · Ask before granting access or allow.",
		},
	];
	if (app.view.layout === "mission")
		rows.push({
			id: "relentless",
			label: "Relentless",
			scope: "Session",
			value: app.view.relentless ? "On" : "Off",
			choices: ["Off", "On"],
			hint: "/relentless · Autonomous retries without prompts.",
		});
	void app.chooseSetting(rows).then((selection) => {
		if (!selection) return;
		const { id, value } = selection;
		if (id === "rounds") {
			try {
				options.setRounds(Number(value));
				app.note(`Saved /auto-improve · ${value} round${value === "1" ? "" : "s"} by default.`);
			} catch (error) {
				app.note(`Could not save auto-improve rounds. ${(error as Error).message}`);
			}
		} else if (id === "sandbox") app.runCommand("sandbox", value === "Off · local" ? "off" : "on");
		else if (id === "network") app.runCommand("network", value === "On" ? "on" : "off");
		else app.runCommand(id);
	});
	return true;
}
