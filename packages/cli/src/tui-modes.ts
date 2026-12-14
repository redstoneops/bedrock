import { AutoImprove, DEFAULT_IMPROVEMENT_ROUNDS, MAX_IMPROVEMENT_ROUNDS } from "@bedrock/core";
import type { BedrockConfig, Effort } from "@bedrock/protocol";
import type { Sandbox } from "@bedrock/sandbox";
import type { MissionApp } from "@bedrock/tui";
import type { Models } from "@earendil-works/pi-ai";
import { saveViewSettings, viewSettings } from "./settings.ts";
import { effortCommand } from "./tui-effort.ts";
import { showSettings } from "./tui-settings.ts";

interface Actions {
	submit: (goal: string) => void;
	stop: () => void;
	effort?: (value: Effort) => void;
	sandbox?: () => Sandbox;
	checkpoint?: () => void;
}

function valid(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_IMPROVEMENT_ROUNDS;
}

/** One request consumes an armed loop. Manual steering never starts a second loop. */
export function tuiModes(app: MissionApp, config: BedrockConfig, models: Models, actions: Actions) {
	const prefs = viewSettings();
	let rounds = valid(prefs.rounds) ? prefs.rounds : DEFAULT_IMPROVEMENT_ROUNDS;
	app.view.verbose = prefs.verbose !== false;
	app.view.effort = config.roles.roles.worker?.effort ?? "off";
	let armed: number | undefined;
	let current: AutoImprove | undefined;
	function begin(goal: string) {
		if (!armed) return;
		const total = armed;
		armed = undefined;
		current = new AutoImprove(goal, total, ({ round, total, phase, text }) => {
			app.view.autoImprove = phase === "work" || phase === "review" ? { round, total, phase } : undefined;
			const label = `↻ ${round}/${total}`;
			if (phase === "work" && round > 1) {
				app.note(`✦ Review · ${text}`);
				app.note(`${label} · Apply the suggestion and verify it`);
			} else app.note(`${label} · ${text}`);
			if (phase === "review") actions.checkpoint?.();
		});
		return current;
	}
	function finish() {
		current?.cancel("Stopped before the next delivery");
		current = undefined;
		app.view.autoImprove = undefined;
	}
	function command(name: string, args: string): boolean {
		if (name === "settings")
			return showSettings(app, {
				rounds,
				config,
				sandbox: actions.sandbox?.(),
				setRounds(value) {
					if (!valid(value)) throw new Error("Use a number from 1 to 100.");
					saveViewSettings({ rounds: value });
					rounds = value;
				},
			});
		if (name === "effort")
			return effortCommand(
				app,
				config,
				args,
				(value) => {
					saveViewSettings({ effort: value });
					actions.effort?.(value);
				},
				models,
			);
		if (name === "verbose") {
			if (!["", "on", "off", "status"].includes(args)) {
				app.note("Use /verbose [on|off|status]");
				return true;
			}
			try {
				if (args !== "status") {
					const verbose = args ? args === "on" : !app.view.verbose;
					saveViewSettings({ verbose });
					app.view.verbose = verbose;
				}
				app.note(
					`Verbose ${app.view.verbose ? "on · expanded tool output and timing" : "off · compact cards"} · /tools for details`,
				);
			} catch (error) {
				app.note(`Could not save display preference. ${(error as Error).message}`);
			}
			return true;
		}
		if (name !== "auto-improve") return false;
		if (args === "stop" || args === "off") {
			armed = undefined;
			if (current) {
				current.cancel();
				actions.stop();
			} else app.note("Auto-improve off");
			return true;
		}
		if (args === "status" || current || app.view.busy) {
			app.note(
				current
					? `Auto-improve · ${current.completed}/${current.total} delivered · /auto-improve stop`
					: app.view.busy
						? "Wait for the current request to finish."
						: armed
							? `Next prompt · ${armed} rounds`
							: `Auto-improve off · default ${rounds} rounds`,
			);
			return true;
		}
		const [first] = args.split(/\s+/);
		const numbered = /^[+-]?\d/.test(first);
		const limit = numbered ? Number(first) : rounds;
		if (!valid(limit) || (numbered && !/^\d+$/.test(first))) {
			app.note("Use /auto-improve [1–100] [goal] or /auto-improve stop");
			return true;
		}
		armed = limit;
		const goal = numbered ? args.slice(first.length).trim() : args;
		if (!goal) app.note(`↻ Next prompt · ${limit} rounds · /auto-improve stop to disarm`);
		else {
			app.view.panel = undefined;
			app.view.scroll = 0;
			actions.submit(goal);
		}
		return true;
	}
	return { command, begin, finish };
}
