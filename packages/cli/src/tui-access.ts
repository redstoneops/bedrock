// Project access controls shared by Mission Control and Quick.
import type { BedrockConfig } from "@bedrock/protocol";
import { type Sandbox, sandboxBackend } from "@bedrock/sandbox";
import type { MissionApp } from "@bedrock/tui";
import { loadConfig, setSandbox } from "./config.ts";
import { saveSandbox } from "./settings.ts";

function backendFor(config: BedrockConfig) {
	return sandboxBackend(config.permissions, config.isolation === "container" ? config.containerImage : undefined);
}

export function displayAccess(app: MissionApp, config: BedrockConfig): void {
	const backend = backendFor(config);
	if (config.permissions === "yolo") {
		app.view.access = "LOCAL · no sandbox";
		app.view.accessWarning =
			"Full local access. Commands run as you without approval. Use /sandbox on for protection.";
	} else if (backend === "none") {
		app.view.access = "POLICY ONLY · no OS sandbox";
		app.view.accessWarning =
			"No OS sandbox available. Shell files and network are unrestricted. Configure a container for isolation.";
	} else {
		app.view.access = `SANDBOX · ${backend} · net ${config.network === "all" ? "on" : "ask"}`;
		app.view.accessWarning = undefined;
	}
	if (config.permissions !== "yolo" && app.allowAll) app.view.access += " · allow-all";
	app.tui.requestRender();
}

/** A policy change takes effect only between turns. Persist first so failed writes leave the current mode intact. */
export function accessCommand(
	app: MissionApp,
	config: BedrockConfig,
	workspace: string,
	command: string,
	args: string,
	quick?: { sandbox: Sandbox; restart(): void },
): boolean {
	const wanted = args.trim().toLowerCase();
	if (command === "network") {
		if (backendFor(config) === "none") {
			app.note("Shell network is unrestricted without an OS sandbox. Use /sandbox on and check /sandbox status.");
		} else if (wanted && !["on", "all", "off", "none"].includes(wanted)) {
			app.note("Usage: /network [on|off]");
		} else if (wanted && app.view.busy) {
			app.note("Wait for the current turn to finish before changing shell network access.");
		} else {
			if (wanted) {
				config.network = wanted === "on" || wanted === "all" ? "all" : "none";
				quick?.sandbox.setNetwork(config.network);
				displayAccess(app, config);
			}
			app.note(`Shell network: ${config.network === "all" ? "on" : "ask on first use"}`);
		}
		return true;
	}
	if (command !== "sandbox") return false;
	if (wanted === "status") {
		const approvals = app.allowAll ? "automatic" : "ask when required";
		app.note(`${app.view.access} · ${config.permissions} · approvals: ${approvals} · /sandbox on or /sandbox off`);
		return true;
	}
	if (wanted && wanted !== "on" && wanted !== "off") {
		app.note("Usage: /sandbox [on|off|status]");
		return true;
	}
	if (app.view.busy) {
		app.note("Wait for the current turn to finish before switching access modes.");
		return true;
	}
	const enabled = wanted !== "off";
	try {
		saveSandbox(workspace, enabled);
	} catch (error) {
		app.note(`Access unchanged. Could not save the project preference: ${(error as Error).message}`);
		return true;
	}
	if (enabled && config.permissions === "yolo") {
		// Restore an existing strict policy when turning protection back on.
		config.permissions = loadConfig(workspace).config.permissions;
	}
	setSandbox(config, enabled);
	app.setAllowAll(!enabled);
	quick?.restart();
	displayAccess(app, config);
	app.note(
		`Saved for this project · ${app.view.access} · ${app.view.accessWarning ?? "Bedrock asks before restricted actions."}`,
	);
	return true;
}
