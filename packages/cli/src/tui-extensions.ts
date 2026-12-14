import { stripVTControlCharacters } from "node:util";
import { ArtifactStore } from "@bedrock/context";
import type { LiveSession } from "@bedrock/core";
import type { BedrockConfig } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import type { MissionApp } from "@bedrock/tui";

export function showExtensions(
	app: MissionApp,
	live: LiveSession,
	workspace: string,
	config: BedrockConfig,
	args: string,
): boolean {
	const sandbox = new Sandbox({ workspace, preset: config.permissions, autonomous: false });
	const { entries, warnings } = live.catalog({ workspace, sandbox, artifacts: new ArtifactStore({ kind: "memory" }) });
	const name = args.trim();
	const selected = entries.find((entry) => entry.name === name);
	const skill = live.skills.get(name);
	const lines = name
		? selected
			? [
					`${selected.name}   ·   ${selected.scope}`,
					selected.description,
					"",
					...(selected.instructions ? [selected.instructions, ""] : []),
					...(selected.code ? ["JavaScript   ·   function body (input)", selected.code] : []),
				]
			: skill
				? [skill.name, skill.description, "", skill.body]
				: ["No match. Run /extensions to see available names."]
		: [
				"TOOLS & GUIDANCE",
				...entries.map((e) => `${e.code ? "✦" : "◇"}  ${e.name}  ·  ${e.scope}  ·  ${e.description}`),
				...(!entries.length ? ["No live extensions yet. Ask the agent to create a tool."] : []),
				"",
				"SESSION SKILLS",
				...[...live.skills.values()].map((s) => `▥  ${s.name}  ·  ${s.description}`),
				...(!live.skills.size ? ["No session skills. /skills lists installed skills."] : []),
				"",
				"/extensions <name>   Inspect source and guidance",
				"Project manifests refresh before each model request.",
			];
	app.showPanel(
		"✦  LIVE EXTENSIONS",
		[...lines, ...warnings.map((w) => `! ${w}`)].flatMap((line) =>
			stripVTControlCharacters(line)
				.split("\n")
				.map((row) => row.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")),
		),
	);
	return true;
}
