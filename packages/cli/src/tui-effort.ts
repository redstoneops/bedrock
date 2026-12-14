// The model catalogue is authoritative. Some models skip intermediate levels or require reasoning.
import { parseModelRef } from "@bedrock/ai";
import type { BedrockConfig, Effort } from "@bedrock/protocol";
import type { MissionApp } from "@bedrock/tui";
import { clampThinkingLevel, getSupportedThinkingLevels, type Models } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

const descriptions: Record<Effort, string> = {
	off: "Request no extra reasoning.",
	minimal: "Keep reasoning to a minimum for straightforward edits.",
	low: "Use light reasoning for routine tasks.",
	medium: "Balance depth and speed for everyday coding.",
	high: "Spend more time on difficult debugging and design.",
	xhigh: "Allow deeper analysis of complex problems.",
	max: "Use the highest effort. May cost more and take longer.",
};

export function isEffort(value: unknown): value is Effort {
	return typeof value === "string" && Object.hasOwn(descriptions, value);
}

function currentModel(app: MissionApp, config: BedrockConfig) {
	const shown = app.view.model;
	return shown && !shown.startsWith("auto (") && shown.includes("/")
		? shown
		: (config.roles.roles.worker?.model ?? config.roles.default);
}

export function effortCommand(
	app: MissionApp,
	config: BedrockConfig,
	args: string,
	onChange: (effort: Effort) => void,
	models?: Models,
): true {
	const ref = currentModel(app, config);
	const requested = args.trim().toLowerCase();
	if (app.view.busy && requested !== "status") {
		app.note("Wait for the current turn to finish before changing reasoning effort.");
		return true;
	}
	try {
		const { provider, id } = parseModelRef(ref);
		const model = (models ?? builtinModels()).getModel(provider, id);
		if (!model) {
			app.note(`No effort information for ${ref}. Select a model with /model first.`);
			return true;
		}
		const available = getSupportedThinkingLevels(model);
		const current = clampThinkingLevel(model, config.roles.roles.worker?.effort ?? "off");
		const options = available.join(" | ");
		const apply = (value?: string) => {
			if (value === undefined) return;
			if (!isEffort(value) || !available.includes(value)) {
				app.note(`Choose an effort supported by ${ref}. Use /effort ${options}.`);
				return;
			}
			if (app.view.busy || currentModel(app, config) !== ref) {
				app.note("The active task or model changed. Reopen /effort to choose again.");
				return;
			}
			try {
				// Persist first. A failed write must not leave the UI and the worker disagreeing.
				onChange(value);
				config.roles.roles.worker = { ...config.roles.roles.worker, effort: value };
				app.view.effort = value;
				app.note(`Worker effort · ${value} · ${ref}`);
			} catch (error) {
				app.note(`Effort unchanged. ${(error as Error).message}`);
			}
		};
		if (requested === "status") app.note(`Worker effort · ${current} · ${ref} · supported: ${options}`);
		else if (requested) apply(requested);
		else {
			const items = available.map((level) => ({
				value: level,
				label: level === current ? `★ ${level}` : level,
				description: descriptions[level],
			}));
			items.sort((a, b) => Number(b.value === current) - Number(a.value === current));
			void app
				.choose(`Worker effort · ${ref}`, items)
				.then(apply)
				.catch((error) => app.note((error as Error).message));
		}
	} catch {
		app.note("Could not resolve reasoning levels. Choose a model with /model and retry.");
	}
	return true;
}
