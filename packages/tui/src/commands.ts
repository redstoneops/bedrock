// One command catalog for inline completion, Ctrl+P and topic-specific help.
interface Command {
	name: string;
	description: string;
	argumentHint?: string;
	missionOnly?: boolean;
}

const groups: Record<string, Command[]> = {
	ACCOUNT: [
		{ name: "login", description: "Sign in to a provider", argumentHint: "[provider] [oauth|api-key]" },
		{ name: "model", description: "Select a model for all roles", argumentHint: "[provider|provider/model|auto]" },
		{ name: "settings", description: "Adjust model, effort, display, rounds and access" },
		{ name: "effort", description: "Select worker reasoning effort", argumentHint: "[level | status]" },
		{ name: "verbose", description: "Expand output, timing and activity", argumentHint: "[on|off]" },
		{ name: "providers", description: "Connect a cloud or local provider", argumentHint: "[query]" },
		{ name: "logout", description: "Remove a saved login", argumentHint: "[provider]" },
	],
	WORK: [
		{
			name: "auto-improve",
			description: "Work, review and improve (20 rounds by default)",
			argumentHint: "[rounds] [goal | stop | status]",
		},
		{ name: "cheering-goal", description: "Start a mission with advisor updates", argumentHint: "<goal>" },
		{ name: "goal", description: "Start a mission", argumentHint: "<goal>", missionOnly: true },
		{ name: "plan", description: "Inspect the plan or preview a task offline", argumentHint: "[goal]" },
		{ name: "tasks", description: "Show the live checklist" },
		{ name: "jobs", description: "Follow background commands and agents", argumentHint: "[id | stop <id>]" },
		{ name: "progress", description: "Track work, checks and next steps" },
		{ name: "tools", description: "Inspect calls, output and diffs", argumentHint: "[filter]" },
		{ name: "btw", description: "Ask a question without steering", argumentHint: "<question>" },
		{ name: "sidechat", description: "Open a parallel chat", argumentHint: "[question|close|clear]" },
		{ name: "relentless", description: "Toggle autonomous mode", missionOnly: true },
	],
	VERIFICATION: [
		{ name: "checks", description: "Inspect check status and duration", missionOnly: true },
		{ name: "gate", description: "Show check results", missionOnly: true },
		{ name: "proof", description: "Review the answer, files and checks", missionOnly: true },
		{ name: "agents", description: "Toggle the agent hub", missionOnly: true },
		{ name: "ledger", description: "Toggle evidence (Ctrl+L)", missionOnly: true },
		{ name: "sidebar", description: "Toggle plan and gate details (Ctrl+B)", missionOnly: true },
	],
	SESSION: [
		{
			name: "extensions",
			description: "Inspect live tools, instructions and session skills",
			argumentHint: "[name]",
		},
		{ name: "context", description: "Inspect the model window or undo manual compaction", argumentHint: "[full]" },
		{ name: "compact", description: "Condense earlier turns and keep the original chat" },
		{ name: "history", description: "Search prompts to edit (Ctrl+R)", argumentHint: "[query]" },
		{ name: "resume", description: "Reopen a project session", argumentHint: "[session-id]" },
		{ name: "fork", description: "Branch from a session", argumentHint: "[title|session-id]" },
		{ name: "shortcuts", description: "Show keyboard shortcuts" },
		{ name: "status", description: "Inspect this session" },
		{ name: "cost", description: "Show spend and budget" },
		{ name: "sandbox", description: "Protect this project or check access", argumentHint: "[on|off|status]" },
		{ name: "network", description: "Manage shell network access", argumentHint: "[on|off]" },
		{ name: "skills", description: "List or install skills", argumentHint: "[add <path>]" },
		{ name: "skill", description: "Choose a session skill", argumentHint: "[name|off]" },
		{ name: "clear", description: "Clear the visible transcript" },
		{ name: "quit", description: "Leave Bedrock" },
	],
};

const help: Command = { name: "help", description: "Find a command or shortcut", argumentHint: "[topic]" };
const SLASH_COMMANDS = [help, ...Object.values(groups).flat()];

export function commandsFor(layout: "mission" | "chat"): Command[] {
	return SLASH_COMMANDS.filter((command) => !command.missionOnly || layout === "mission");
}

export function shortcuts(layout: "mission" | "chat"): string[] {
	return [
		"Ctrl+P  Search commands     Tab  Complete     Esc  Close",
		"Ctrl+O  Focus side chat    PgUp / PgDn  Scroll",
		"Ctrl+R  Search prompts     ↑ / ↓   Recall prompts",
		"Ctrl+U  Clear search in a picker",
		"Esc     Interrupt when working or back out of a menu",
		"Ctrl+K / Cmd+K  Clear draft    Ctrl+C  Twice to clear, four times to quit",
		...(layout === "mission" ? ["/agents  Agents   Ctrl+L  Evidence   Ctrl+B  Strategy and gate"] : []),
	];
}

export function commandHelp(layout: "mission" | "chat", query: string): string[] {
	const terms = query.trim().toLowerCase().replace(/^\//, "").split(/\s+/);
	const lines: string[] = [];
	for (const [group, commands] of Object.entries({ ...groups, SHORTCUTS: [help] })) {
		const rows = commands
			.filter((command) => !command.missionOnly || layout === "mission")
			.map(
				({ name, description, argumentHint }) =>
					`/${name}${argumentHint ? ` ${argumentHint}` : ""}  ·  ${description}`,
			)
			.filter((line) => terms.every((term) => `${group} ${line}`.toLowerCase().includes(term)));
		if (rows.length) lines.push(group, ...rows, "");
	}
	if (!lines.length) return ["No commands match. Try /help or use Ctrl+P to search."];
	if (!query || query === "shortcuts") lines.push(...shortcuts(layout));
	return lines;
}

export const SLASH_HELP = commandHelp("mission", "");
