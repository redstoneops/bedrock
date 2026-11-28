import type { MissionApp } from "@bedrock/tui";
import {
	addSkill,
	listAllSkills,
	localSkillsDirectory,
	resolveInstallDirectory,
	skillContext,
	skillsDirectory,
} from "./user-skills.ts";

export function tuiSkills(app: MissionApp, workspace: string, initial: string[]) {
	let active = initial;
	const activate = (name: string) => {
		const next = name === "!off" ? [] : [name];
		skillContext(next, undefined, workspace);
		active = next;
		app.note(active.length ? `Skill selected: ${name}.` : "Skills disabled for this session.");
	};
	return {
		context: () => skillContext(active, undefined, workspace),
		command(command: string, args: string): boolean {
			if (command !== "skills" && command !== "skill") return false;
			if (app.view.busy) {
				app.note("Manage skills when the session is idle.");
				return true;
			}
			try {
				if (command === "skill") {
					if (args) activate(args === "off" ? "!off" : args);
					else {
						const installed = listAllSkills(workspace).filter((skill) => skill.valid);
						void app
							.choose(`Select a skill · active: ${active.join(", ") || "none"}`, [
								{ value: "!off", label: "No skill", description: "Disable session skills" },
								...installed.map(({ name, description, source }) => ({
									value: name,
									label: name,
									description: `[${source}] ${description}`,
								})),
							])
							.then((name) => {
								if (name) activate(name);
							})
							.catch((error: Error) => app.note(error.message));
					}
				} else if (command === "skills" && args.startsWith("add ")) {
					const raw = args.slice(4).trim();
					const local = raw.startsWith("--local ");
					const pathArg = local ? raw.slice("--local ".length).trim() : raw;
					const dest = resolveInstallDirectory(workspace, { local });
					const skill = addSkill(pathArg, workspace, dest);
					app.note(`Installed ${skill.name} at ${skill.path}. Use /skill ${skill.name} to activate it.`);
				} else if (!args) {
					const installed = listAllSkills(workspace);
					app.showPanel("SKILLS (.agent/skills + global)", [
						`Project repo: ${localSkillsDirectory(workspace)}`,
						`User store:   ${skillsDirectory()}`,
						`Active: ${active.join(", ") || "none"}`,
						"Install: /skills add [--local] <path> · activate: /skill <name> · disable: /skill off",
						"",
						...(installed.length
							? installed.map(
									({ name, description, source }) =>
										`[${source}] ${name}${description ? ` — ${description}` : ""}`,
								)
							: ["No skills installed."]),
					]);
				} else app.note("Usage: /skills [add [--local] <path>] or /skill <name|off>");
			} catch (error) {
				app.note((error as Error).message);
			}
			return true;
		},
	};
}
