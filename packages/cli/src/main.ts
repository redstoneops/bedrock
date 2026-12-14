// @bedrock/cli: the bedrock command.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { Ai, hasUnknownPricing, isLocalProvider, refreshModelCatalog } from "@bedrock/ai";
import {
	type ChatContext,
	LiveSession,
	loadExtensions,
	MissionController,
	type MissionOptions,
	QUICK_SYSTEM_PROMPT,
	QuickSession,
	type QuickSessionOptions,
	restoredChatContext,
	runMission,
	scout,
} from "@bedrock/core";
import { recoverSessions } from "@bedrock/daemon";
import { compileGate, describeResult, runGate } from "@bedrock/gate";
import {
	compareRuns,
	createMissionRunner,
	formatLabCost,
	listPendingRuns,
	listRuns,
	loadRunById,
	loadSuite,
	loadTerminalBenchTasks,
	replayEvolution,
	reportComparison,
	reportRun,
	resolveLabLimits,
	runSuite,
} from "@bedrock/lab";
import {
	defaultPlaybookPath,
	forkGlobalSession,
	formatSessionAge,
	type GlobalSessionMeta,
	type GlobalSessionStatus,
	listAllGlobalSessions,
	listProjectSessions,
	loadGlobalSession,
	Playbook,
	saveGlobalSession,
} from "@bedrock/memory";
import type {
	BedrockConfig,
	BedrockEvent,
	Id,
	Mission,
	PermissionDecision,
	PermissionRequest,
	Role,
} from "@bedrock/protocol";
import { createId, shortId } from "@bedrock/protocol";
import { Sandbox, validateWebHost } from "@bedrock/sandbox";
import { MissionApp, partialDetails, plainToolCall, resultLabel, reviewDetails } from "@bedrock/tui";
import { btwCommand } from "./btw.ts";
import { applyGlobalModel, applyOverrides, loadConfig } from "./config.ts";
import { appendHistory, loadHistory } from "./history.ts";
import { watchInterrupt } from "./interrupt.ts";
import { validateLimits } from "./limits.ts";
import { showProviders, signIn, signOut, terminalAsker } from "./login.ts";
import {
	assertExternalAuth,
	createAi,
	createRuntime,
	isInteractive,
	prepareAi,
	prepareCatalog,
	providerModels,
	type Runtime,
	readLine,
} from "./runtime.ts";
import { installScript, loadScript } from "./scripted.ts";
import { createSideChat } from "./sidechat.ts";
import { accessCommand, displayAccess } from "./tui-access.ts";
import { tuiAccount } from "./tui-account.ts";
import { contextCommand, contextLabel } from "./tui-context.ts";
import { showExtensions } from "./tui-extensions.ts";
import { showJobs } from "./tui-jobs.ts";
import { missionCommand } from "./tui-mission.ts";
import { tuiModes } from "./tui-modes.ts";
import { formatSessionBadge, replaySessionTranscript, tuiSessions } from "./tui-sessions.ts";
import { tuiSkills } from "./tui-skills.ts";
import { addSkill, listAllSkills, resolveInstallDirectory, skillContext } from "./user-skills.ts";

const VERSION = "0.1.0";
// Keep the search credential out of child shells, gate commands, and worker kernels.
const BRAVE_KEY = process.env.BRAVE_SEARCH_API_KEY?.trim();
delete process.env.BRAVE_SEARCH_API_KEY;

const HELP = `bedrock — agents that stand on verified ground

Usage:
  bedrock                                  Mission Control (TUI): enter a goal
  bedrock "describe a task"                start working in the current folder, even without project checks
  bedrock run --goal "..." [--gate "cmd"]  autonomous mission (TUI on a terminal, prose/JSONL otherwise)
  bedrock quick [prompt...]                plain agent loop, no gate (chat TUI on a terminal)
  bedrock scout                            print the scout report for this repo
  bedrock gate [--gate "cmd"]              compile and run the gate once, no agent
  bedrock models [query]                   list models from the pi catalog
  bedrock providers [query]                list providers and authentication methods
  bedrock login [provider] [oauth|api-key]  sign in via OAuth or save an API key
  bedrock logout <provider>                remove saved credentials
  bedrock skills [list|add [--local] <path>] manage project (.agents/skills) and user skills
  bedrock sessions [--all]                 list sessions saved in ~/.sessions (and interrupted runs)
  bedrock fork [session-id]                fork a saved session for this project into a new branch
  bedrock proof [mission-id]               print the latest (or a given) proof of work
  bedrock lab run [suite.json] [--attempts k] [--tags a,b] [--resume]
                                           run a benchmark or resume the only matching partial run
  bedrock lab resume <id> [suite.json]     resume an interrupted run with the same flags
  bedrock lab runs                         list completed scores and pending progress
  bedrock lab compare <before> <after>     compare two saved runs with matched task inputs
  bedrock lab replay <plan.json>           review a recorded promotion decision offline
  bedrock lab tb <tasks-dir>               list Terminal-Bench tasks as Bedrock tasks
  bedrock --version | --help

Options:
  --goal <text>        the mission goal (with or without run)
  --strict-gate        require verification even when the project has no checks
  --gate <cmd>         a gate command; repeatable, always included, never weakened
  --model <ref>        global model for all roles (provider/model); --role targets a single role
  --skill <name>       activate an installed skill (run or quick; repeat up to three)
  --extension <file>   load a trusted local extension for a mission (repeatable)
  --commit             commit a verified result to a feature branch
  --pr                 commit, push the branch and open a pull request
  --auto-merge         request automatic merge for the pull request
  --[no-]web           web_search (arXiv, GitHub, Stack Overflow, Wikipedia, npm; Brave with
                       BRAVE_SEARCH_API_KEY), web_fetch and browser (default on)
  --web-host <host>    restrict web_fetch and browser to these exact hostnames; repeatable
  --sandbox            enable the protected policy and request approvals for this run
  --no-sandbox         local access (default). Commands run as you with network and no approval
  --dangerously-skip-permissions
                       alias for --no-sandbox. Use /sandbox on|off in the TUI to save a project preference
  --hours <n>          long-horizon mode: keep trying new rounds for up to n hours (and --max-usd)
  --relentless         never-give-up autonomous mode: no human prompts, cross-model rotation, max persistence
  --resume             list & resume saved sessions from ~/.sessions for this directory (or mission checkpoint)
  --max-usd <n>        budget in dollars
  --max-attempts <n>   optional total worker limit across all rounds
  --parallel <n>       maximum parallel workers per round (default from config, 4)
  --turns <n>          optional per-worker turn limit
  --permissions <p>    yolo | standard | strict
  --isolation <i>      worktree | copy | container
  --network <n>        none | all: shell network inside the sandbox (asks on first need)
  --[no-]advisor       advisor model notes every few turns (default from config)
  --[no-]red-team      adversarial L4 review of passing candidates (default from config)
  --kernel             give workers a persistent Python kernel
  --no-tui             plain output even on a terminal
  --json               JSONL event stream. Exit zero only for a verified pass (implies --no-tui)
  --yes                approve the compiled gate without asking

In Mission Control, type /cheering-goal <goal> for a mission with advisor updates.
TUI: Ctrl+K clears the draft. Ctrl+C twice clears it, four times quits. Esc interrupts work.
With --no-tui on a terminal, press Ctrl+C twice within 1.5s to interrupt.

State lives in <workspace>/.bedrock: SQLite ledger, JSONL session logs, artifacts,
audit log, the Chest (recipe/plan/progress/failures) and proof.md per mission.
Workers normally use git worktrees under ~/.bedrock/worktrees. Local commands can
write outside a worktree. Use --sandbox for the protected policy.`;

interface Cli {
	command: string;
	positionals: string[];
	values: Record<string, string | string[] | boolean | undefined>;
	web?: MissionOptions["web"];
	longHorizon?: boolean;
	relentless?: boolean;
}

function parseCli(): Cli {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		allowNegative: true,
		options: {
			goal: { type: "string" },
			"strict-gate": { type: "boolean" },
			gate: { type: "string", multiple: true },
			model: { type: "string" },
			skill: { type: "string", multiple: true },
			extension: { type: "string", multiple: true },
			commit: { type: "boolean" },
			pr: { type: "boolean" },
			"auto-merge": { type: "boolean" },
			web: { type: "boolean" },
			"web-host": { type: "string", multiple: true },
			sandbox: { type: "boolean" },
			"dangerously-skip-permissions": { type: "boolean" },
			hours: { type: "string" },
			relentless: { type: "boolean" },
			resume: { type: "boolean" },
			local: { type: "boolean" },
			all: { type: "boolean" },
			role: { type: "string" },
			"max-usd": { type: "string" },
			"max-attempts": { type: "string" },
			turns: { type: "string" },
			parallel: { type: "string" },
			permissions: { type: "string" },
			isolation: { type: "string" },
			network: { type: "string" },
			advisor: { type: "boolean" },
			"red-team": { type: "boolean" },
			kernel: { type: "boolean" },
			attempts: { type: "string" },
			tags: { type: "string" },
			tui: { type: "boolean" },
			json: { type: "boolean" },
			yes: { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean", short: "v" },
		},
	});
	// A single quoted phrase is unambiguous. Keep single words reserved for commands so a typo
	// such as "modles" never silently starts a mission that can write to the current directory.
	if (positionals.length === 0 && values.goal !== undefined) return { command: "run", positionals, values };
	if (positionals.length === 1 && /\S\s+\S/.test(positionals[0]) && values.goal === undefined)
		return { command: "run", positionals, values };
	return { command: positionals[0] ?? "", positionals: positionals.slice(1), values };
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const list = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.map(String) : undefined);

function number(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 0)
		throw new Error(`expected a non-negative number, got "${String(value)}"`);
	return parsed;
}

function wantsTui(cli: Cli): boolean {
	return isInteractive() && cli.values.json !== true && cli.values.tui !== false;
}

/** Prints an event as one JSON line, for `--json` and CI. */
function jsonEmitter(): (event: BedrockEvent) => void {
	return (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
}

/** Human-readable stream of mission events, for pipes and logs. */
function proseEmitter(): (event: BedrockEvent) => void {
	let streamed = "";
	let hasChecks = false;
	return (event) => {
		switch (event.type) {
			case "mission_phase":
				// Empty phases are noise in a pipe. The check count and final result have their own records.
				if (event.phase === "gate" || event.phase === "done") break;
				if (!hasChecks && (event.phase === "plan" || event.phase === "verify")) break;
				process.stdout.write(`\n[${event.phase}]\n`);
				break;
			case "gate_compiled":
				hasChecks = event.checks > 0;
				if (hasChecks) process.stdout.write(`gate: ${event.checks} checks\n`);
				break;
			case "assistant_delta":
				streamed = event.append ? streamed + event.text : event.text;
				process.stdout.write(event.text);
				break;
			case "tool_call":
				// Open tasks print the complete response once on mission_finish.
				if (!hasChecks && event.card.name === "finish" && event.card.status !== "error") break;
				if (event.card.status !== "running" || event.card.reason || event.card.name === "bash")
					process.stdout.write(`\n${plainToolCall(event.card)}\n`);
				break;
			case "check_feedback": {
				const { status, command, attempt } = event.feedback;
				if (status === "recheck") process.stdout.write(`\n  Pending retest: ${command}\n`);
				if (status === "recovered") process.stdout.write(`\n  Passed on run ${attempt}: ${command}\n`);
				break;
			}
			case "advisor_note":
				process.stdout.write(`\n  advisor ${event.note.tag}: ${event.note.text}\n`);
				break;
			case "verification":
				if (event.result.visible.length || event.result.holdout.length)
					process.stdout.write(`\n${describeResult(event.result)}\n`);
				break;
			case "budget_decision":
				process.stdout.write(`\nbudget: ${event.decision.action} (${event.decision.reason})\n`);
				break;
			case "notice":
				process.stdout.write(`\n${event.level === "info" ? "" : `${event.level}: `}${event.text}\n`);
				break;
			case "mission_finish": {
				const proof = event.proof;
				const lines = [`== ${resultLabel(proof)} ==`];
				if (proof.review) {
					if (proof.review.summary.trim() !== streamed.trim()) lines.push(proof.review.summary);
					lines.push(...reviewDetails(proof.review), proof.summary);
					for (const item of proof.unverified) lines.push(`Unverified: ${item}`);
					for (const risk of proof.risks) lines.push(`Risk: ${risk}`);
				} else lines.push(proof.summary, ...partialDetails(proof));
				process.stdout.write(`\n${lines.join("\n")}\n`);
				break;
			}
		}
	};
}

async function main(): Promise<number> {
	let cli: Cli;
	try {
		cli = parseCli();
		if (!cli.values.help && !cli.values.version) validateLimits(cli.values);
	} catch (error) {
		process.stderr.write(`${(error as Error).message}\n\n${HELP}\n`);
		return 2;
	}
	if (cli.values.version) {
		process.stdout.write(`bedrock ${VERSION}\n`);
		return 0;
	}
	if (cli.values.help || (cli.command === "" && !isInteractive())) {
		process.stdout.write(`${HELP}\n`);
		return 0;
	}

	const workspace = process.cwd();
	const hosts = [...new Set((list(cli.values["web-host"]) ?? []).map(validateWebHost))];
	if (hosts.length > 20) throw new Error("--web-host accepts up to 20 distinct hostnames");
	const skipPermissions = cli.values["dangerously-skip-permissions"] === true;
	if (skipPermissions && cli.values.sandbox === true)
		throw new Error("--sandbox conflicts with --dangerously-skip-permissions");
	const loaded = loadConfig(workspace);
	const config = applyOverrides(loaded.config, {
		model: str(cli.values.model),
		role: str(cli.values.role) as Role | undefined,
		maxUsd: number(cli.values["max-usd"]),
		permissions: str(cli.values.permissions),
		sandbox: skipPermissions ? false : typeof cli.values.sandbox === "boolean" ? cli.values.sandbox : undefined,
		isolation: str(cli.values.isolation),
		network: str(cli.values.network),
		parallel: number(cli.values.parallel),
	});
	if (typeof cli.values.advisor === "boolean") config.loop.advisor = cli.values.advisor;
	if (typeof cli.values["red-team"] === "boolean") config.loop.redTeam = cli.values["red-team"];
	if (cli.values.kernel === true) config.loop.kernel = true;
	const webMode = cli.values.web === false ? "off" : cli.values.web === true ? "full" : config.web;
	if (webMode !== "off")
		cli.web = {
			search: true,
			braveKey: BRAVE_KEY,
			hosts: webMode === "full" ? (hosts.length ? hosts : ["*"]) : hosts,
		};
	const hours = number(cli.values.hours);
	if (hours !== undefined) {
		config.budget = { ...config.budget, wallClockMs: Math.round(hours * 3_600_000) };
		cli.longHorizon = true;
	}
	if (cli.values.relentless === true || config.loop.relentless === true) {
		cli.relentless = true;
		cli.longHorizon = true;
		config.loop = {
			...config.loop,
			advisor: true,
			redTeam: true,
			relentless: true,
		};
	}
	for (const warning of loaded.warnings) process.stderr.write(`config: ${warning}\n`);

	switch (cli.command) {
		case "":
			return missionMode(cli, config, workspace, undefined);
		case "run": {
			const goal = str(cli.values.goal) ?? cli.positionals.join(" ");
			if (goal.trim().length === 0) {
				process.stderr.write('run mode needs --goal "..."\n');
				return 2;
			}
			return missionMode(cli, config, workspace, goal);
		}
		case "quick":
			return quickMode(cli, config, workspace);
		case "scout":
			process.stdout.write(`${JSON.stringify(scout({ workspace }), null, 2)}\n`);
			return 0;
		case "gate":
			return gateMode(cli, config, workspace);
		case "models":
			return modelsMode(cli);
		case "providers":
			await showProviders(providerModels(), terminalAsker().say, cli.positionals[0]);
			return 0;
		case "login": {
			if (!isInteractive())
				throw new Error(
					"login needs an interactive terminal; for CI, set the provider's API-key environment variable",
				);
			const [provider, method] = cli.positionals;
			assertExternalAuth(workspace);
			return (await signIn(providerModels(), terminalAsker(), provider, method)) ? 0 : 1;
		}
		case "logout":
			await signOut(providerModels(), cli.positionals[0], terminalAsker().say);
			return 0;
		case "skills": {
			const [action, path] = cli.positionals;
			if (action === "add" && path) {
				const dest = resolveInstallDirectory(workspace, { local: cli.values.local === true });
				const skill = addSkill(path, workspace, dest);
				process.stdout.write(`Installed ${skill.name} at ${skill.path}\n`);
			} else if ((!action || action === "list") && !path) {
				const skills = listAllSkills(workspace);
				for (const { name, description, source } of skills)
					process.stdout.write(`[${source}]\t${name}\t${description}\n`);
				if (!skills.length) process.stdout.write("No skills installed. Use bedrock skills add <path>.\n");
			} else throw new Error("usage: bedrock skills [list|add [--local] <path>]");
			return 0;
		}
		case "sessions":
			return sessionsMode(cli, config, workspace);
		case "fork":
			return forkMode(cli, workspace);
		case "proof":
			return proofMode(cli, config);
		case "lab":
			return labMode(cli, config, workspace);
		default:
			process.stderr.write(`unknown command "${cli.command}"\n\n${HELP}\n`);
			return 2;
	}
}

function newMission(
	runtime: Runtime,
	config: BedrockConfig,
	workspace: string,
	goal: string,
	gateCommands?: string[],
): Mission {
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" });
	return {
		id: runtime.missionId,
		spec: { goal, mode: "run", budget: config.budget, isolation: config.isolation, gateCommands, constraints: [] },
		status: "running",
		phase: "bootstrap",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		workspace,
		baseTree: head.status === 0 ? head.stdout.trim() : "nogit",
		baseCommit: head.status === 0 ? head.stdout.trim() : undefined,
	};
}

interface MissionHooks {
	autoImprove?: MissionOptions["autoImprove"];
	cheeringGoal?: boolean;
	emit: (event: BedrockEvent) => void;
	controller: MissionController;
	ask?: (question: string, options?: string[]) => Promise<string | undefined>;
	onPermission?: (request: PermissionRequest, decision: PermissionDecision) => Promise<boolean>;
	requestNetwork?: (command: string) => Promise<boolean>;
	/** Called with `provider/model` once the worker model is resolved. */
	onModel?: (model: string) => void;
	approveGate?: Parameters<typeof runMission>[0]["approveGate"];
	/** Called with the running cost before each event is emitted. */
	onCost?: (usd: number) => void;
	workerGuidance?: string;
	restoredSession?: GlobalSessionMeta;
	onLive?: (live: LiveSession) => void;
	resumeCheckpoint?: boolean;
	onSessionSaved?: (meta: GlobalSessionMeta) => void;
}

function workerSelection(cli: Cli, config: BedrockConfig, workspace: string) {
	return {
		current: () => config.roles.roles.worker?.model ?? config.roles.default,
		select: (model?: string) => {
			if (model) {
				config.roles = applyGlobalModel(config.roles, model);
				return;
			}
			const restored = applyOverrides(loadConfig(workspace, { ignoreSavedModel: true }).config, {
				model: str(cli.values.model),
				role: str(cli.values.role) as Role | undefined,
			});
			config.roles = restored.roles;
		},
	};
}

/** Runs one mission with the configured harness features. */
async function executeMission(cli: Cli, config: BedrockConfig, workspace: string, goal: string, hooks: MissionHooks) {
	const runtime = createRuntime({ config, workspace, autonomous: true });
	if (runtime.scripted)
		hooks.emit({
			type: "notice",
			missionId: runtime.missionId,
			level: "warning",
			text: `scripted model from ${runtime.scripted} (no real provider)`,
			at: new Date().toISOString(),
		});
	const playbook = config.memory.playbook ? new Playbook({ path: defaultPlaybookPath(config.stateDir) }) : undefined;
	const restored = hooks.restoredSession;
	const sessionId = restored?.sessionId ?? runtime.sessionId;
	const startedAt = restored?.createdAt ?? new Date().toISOString();
	const previous = restored ? loadGlobalSession(workspace, restored.sessionId) : undefined;
	const live = new LiveSession(previous?.live);
	hooks.onLive?.(live);
	const transcript = [...(previous?.fullTranscript ?? previous?.transcript ?? [])];
	if (transcript.at(-1) !== `you: ${goal}`) transcript.push(`you: ${goal}`);
	const streams = new Map<string, number>();
	const unsubscribe = hooks.controller.onChange((event) => {
		if (event.type === "steer") transcript.push(`you: ${event.text}`);
	});
	let modelRef: string | undefined;
	const pushTranscript = (event: BedrockEvent) => {
		if (event.type === "assistant_delta") {
			const index = event.append ? streams.get(event.workerId) : undefined;
			if (index !== undefined) transcript[index] += event.text;
			else streams.set(event.workerId, transcript.push(`assistant: ${event.text}`) - 1);
		} else if (event.type === "tool_call" && event.card.status !== "running") {
			streams.delete(event.card.workerId);
			transcript.push(`tool: ${event.card.label} · ${event.card.status}`);
		} else if (event.type === "advisor_note") transcript.push(`advisor: ${event.note.text}`);
		else if (event.type === "notice") transcript.push(event.text);
		else if (event.type === "mission_phase") transcript.push(`[${event.phase}]`);
		else if (event.type === "budget_decision")
			transcript.push(`budget: ${event.decision.action} (${event.decision.reason})`);
		else if (event.type === "mission_finish") {
			transcript.push(`== ${resultLabel(event.proof)} ==`);
			if (event.proof.review && !transcript.includes(`assistant: ${event.proof.review.summary}`))
				transcript.push(`assistant: ${event.proof.review.summary}`);
		}
	};
	const saveMissionSession = (status: GlobalSessionStatus, turns: number, costUsd: number) => {
		try {
			const payload = saveGlobalSession({
				meta: {
					sessionId,
					kind: "mission",
					workspace,
					title: restored?.title ?? goal,
					createdAt: startedAt,
					updatedAt: new Date().toISOString(),
					model: modelRef,
					turns,
					costUsd,
					status,
					// Older versions wrote a self-reference on first resume.
					parentSessionId: restored?.parentSessionId === sessionId ? undefined : restored?.parentSessionId,
					forkedFromMessages: restored?.forkedFromMessages,
					missionId: runtime.missionId,
					stateDir: config.stateDir,
				},
				transcript,
				lastGoal: goal,
				live: live.snapshot(),
			});
			hooks.onSessionSaved?.(payload.meta);
		} catch {
			// Session index write failure must not abort a mission.
		}
	};
	try {
		await prepareAi(runtime.ai, runtime.scripted, (text) =>
			hooks.emit({
				type: "notice",
				missionId: runtime.missionId,
				level: "warning",
				text,
				at: new Date().toISOString(),
			}),
		);
		const worker = runtime.ai.resolve("worker").model;
		modelRef = `${worker.provider}/${worker.id}`;
		hooks.onModel?.(modelRef);
		saveMissionSession("active", 0, 0);
		let status: GlobalSessionStatus = "failed";
		let turns = 0;
		let costUsd = 0;
		try {
			const outcome = await runMission({
				cheeringGoal: hooks.cheeringGoal,
				autoImprove: hooks.autoImprove,
				live,
				strictGate: cli.values["strict-gate"] === true,
				extensions: await loadExtensions(list(cli.values.extension) ?? [], workspace),
				delivery: cli.values["auto-merge"]
					? "auto-merge"
					: cli.values.pr
						? "pr"
						: cli.values.commit
							? "commit"
							: undefined,
				mission: newMission(runtime, config, workspace, goal, list(cli.values.gate)),
				ai: runtime.ai,
				sandbox: runtime.sandbox,
				artifacts: runtime.artifacts,
				ledger: runtime.ledger,
				eventLog: runtime.eventLog,
				onEvent: (event) => {
					pushTranscript(event);
					hooks.onCost?.(runtime.ai.cost.usd);
					hooks.emit(event);
				},
				controller: hooks.controller,
				ask:
					cli.relentless || !hooks.ask
						? undefined
						: async (question, options) => {
								transcript.push(`assistant: ${question}`);
								const answer = await hooks.ask?.(question, options);
								if (answer) transcript.push(`you: ${answer}`);
								return answer;
							},
				onPermission: hooks.onPermission,
				requestNetwork: hooks.requestNetwork,
				approveGate: cli.relentless
					? async (gate) => ({ ...gate, approved: true, approvedBy: "policy" })
					: hooks.approveGate,
				stateDir: config.stateDir,
				maxAttempts: number(cli.values["max-attempts"]),
				maxParallel: config.loop.maxParallelWorkers,
				turnCap: number(cli.values.turns) ?? config.loop.workerTurnCap,
				modelPlanning: !runtime.scripted,
				workerGuidance: hooks.workerGuidance,
				longHorizon: cli.longHorizon,
				relentless: cli.relentless,
				pinnedModel: Boolean(str(cli.values.model) || config.roles.roles.worker?.model),
				onModel: hooks.onModel,
				resume: hooks.resumeCheckpoint ?? cli.values.resume === true,
				advisor: config.loop.advisor && !runtime.scripted,
				redTeam: config.loop.redTeam && !runtime.scripted,
				reflect: config.memory.playbook && !runtime.scripted,
				playbook,
				kernel: config.loop.kernel,
				isolation: config.isolation === "worktree" ? "worktree" : "inplace",
				edits: [config.edits.default],
				web: cli.web,
			});
			status = outcome.finalState;
			turns = outcome.turns;
			costUsd = outcome.proof.cost.usd;
			return outcome;
		} finally {
			saveMissionSession(status, turns, runtime.ai.cost.usd || costUsd);
		}
	} finally {
		unsubscribe();
		runtime.close();
	}
}

// Switching modes reuses the current settings, never the command that launched the previous screen.
function handoffCli(cli: Cli, skills: string[]): Cli {
	return { ...cli, positionals: [], values: { ...cli.values, goal: undefined, skill: skills, resume: false } };
}

async function missionMode(
	cli: Cli,
	config: BedrockConfig,
	workspace: string,
	goal: string | undefined,
	initial: { cheering?: boolean; resumeId?: string; source?: "resume" | "fork" } = {},
): Promise<number> {
	if (!wantsTui(cli)) {
		if (!goal) return 2;
		const emit = cli.values.json ? jsonEmitter() : proseEmitter();
		const controller = new MissionController();
		const stopWatching = watchInterrupt(() => controller.cancel());
		try {
			const result = await executeMission(cli, config, workspace, goal, {
				emit,
				controller,
				workerGuidance: skillContext(list(cli.values.skill) ?? [], undefined, workspace),
				approveGate: async (gate) => {
					if (!gate.checks.length || config.permissions === "yolo" || cli.values.yes || !isInteractive())
						return { ...gate, approved: true, approvedBy: "policy" };
					process.stdout.write(
						`\nGate: ${gate.rationale}\n${gate.checks.map((check) => `- ${check.name}: ${check.command}`).join("\n")}\n`,
					);
					const answer = await readLine("Run this gate? [Y/n] > ", controller.signal);
					return {
						...gate,
						approved: !controller.cancelled && !answer?.toLowerCase().startsWith("n"),
						approvedBy: "user",
					};
				},
			});
			if (cli.values.json)
				process.stdout.write(
					`${JSON.stringify({ type: "result", finalState: result.finalState, summary: result.proof.summary, review: result.proof.review, partial: result.proof.partial, cost: result.proof.cost, proof: result.proofPath })}\n`,
				);
			else if (result.proofPath) process.stdout.write(`proof: ${result.proofPath}\n`);
			if (controller.cancelled) return 130;
			// Prose reports whether we returned the requested work. JSON callers depend on verified exit codes.
			return result.finalState === "passed" || (result.proof.review && !cli.values.json) ? 0 : 1;
		} catch (error) {
			if (controller.cancelled) return 130;
			process.stderr.write(`bedrock: ${(error as Error).message}\n`);
			return 1;
		} finally {
			stopWatching();
		}
	}

	// Mission Control.
	let controller: MissionController | undefined;
	let lastProof: string | undefined;
	let live = new LiveSession();
	let activeSessionId: string | undefined;
	let pending: { meta: GlobalSessionMeta; goal: string; fork: boolean } | undefined;
	let resumeFromCli = Boolean(goal && cli.values.resume === true);
	let switchToQuickSessionId: string | undefined;
	let finished: (code: number) => void = () => {};
	const done = new Promise<number>((resolve) => {
		finished = resolve;
	});
	let exitCode = 0;
	const models = providerModels();
	let side: Promise<Ai> | undefined;
	const sideAi = () => {
		side ??= (async () => {
			const scriptPath = process.env.BEDROCK_SCRIPT;
			const ai = createAi(config, models, scriptPath);
			await prepareAi(ai, scriptPath);
			return ai;
		})();
		return side;
	};
	const app: MissionApp = new MissionApp({
		history: loadHistory(),
		onHistory: appendHistory,
		onSubmit: (text) => {
			if (account.pending) return;
			if (controller && app.view.busy) {
				controller.steer(text);
				return;
			}
			void start(text);
		},
		onSideChat: (question) => sideChat.ask(question),
		onInterrupt: () => {
			account.cancel();
			sideChat.cancel();
			controller?.cancel();
		},
		onQuit: () => {
			account.cancel();
			sideChat.cancel();
			controller?.cancel();
			finished(exitCode);
		},
		onCommand: (command, args) => {
			if (modes.command(command, args)) return true;
			if (command === "relentless") {
				cli.relentless = !cli.relentless;
				cli.longHorizon = Boolean(cli.relentless || number(cli.values.hours) !== undefined);
				config.loop.relentless = cli.relentless;
				app.view.relentless = cli.relentless;
				app.note(
					cli.relentless
						? "relentless mode ON: autonomous never-give-up loop, no human prompts, cross-model rotation"
						: "relentless mode OFF",
				);
				return true;
			}
			if (accessCommand(app, config, workspace, command, args)) return true;
			if (btwCommand(app, command, args, sideAi)) return true;
			if (account.command(command, args)) return true;
			if (skills.command(command, args)) return true;
			if (sessions.command(command, args)) return true;
			if (command === "jobs") return showJobs(app, controller?.jobs ?? [], args);
			if (command === "extensions") return showExtensions(app, live, workspace, config, args);
			if (contextCommand(app, command, args, () => controller?.contexts ?? [])) return true;
			return missionCommand(app, command, args, {
				workspace,
				strictGate: Boolean(
					cli.values["strict-gate"] || cli.values.commit || cli.values.pr || cli.values["auto-merge"],
				),
				checks: list(cli.values.gate),
				proof: lastProof,
				start: (text, cheering) => void start(text, cheering),
			});
		},
	});
	const account = tuiAccount(app, models, workerSelection(cli, config, workspace));
	const sideChat = createSideChat(app, sideAi);
	const skills = tuiSkills(app, workspace, list(cli.values.skill) ?? []);
	const sessions = tuiSessions({
		app,
		workspace,
		// A mission already persisted its authoritative transcript when it became idle.
		current: () => (activeSessionId ? { sessionId: activeSessionId } : undefined),
		onRestore: (payload, source) => {
			if (payload.meta.kind === "quick") {
				sideChat.cancel();
				switchToQuickSessionId = payload.meta.sessionId;
				finished(0);
				return;
			}
			activeSessionId = payload.meta.sessionId;
			live = new LiveSession(payload.live);
			pending = undefined;
			replaySessionTranscript(app, payload);
			const nextGoal = payload.lastGoal ?? payload.meta.title;
			app.view.goal = nextGoal;
			if (nextGoal && payload.meta.status !== "passed") {
				pending = { meta: payload.meta, goal: nextGoal, fork: source === "fork" };
				app.editor.setText(nextGoal);
				app.note(
					source === "fork"
						? "Press Enter to run this fork or edit the goal."
						: "Press Enter to resume this mission. Editing the goal starts a separate mission.",
				);
			}
		},
	});
	const modes = tuiModes(app, config, models, {
		submit: (goal) => void start(goal),
		stop: () => controller?.cancel(),
	});
	let activeRun: Promise<void> | undefined;
	const start = (goal: string, cheering = false) => {
		activeRun = run(goal, cheering);
		return activeRun;
	};
	const run = async (missionGoal: string, cheeringGoal = false) => {
		// A resume applies to one submission. Later goals on this screen own independent archives.
		const restoredSession =
			pending && (pending.fork || pending.goal.trim() === missionGoal.trim()) ? pending.meta : undefined;
		const resumeCheckpoint = resumeFromCli || Boolean(restoredSession);
		pending = undefined;
		resumeFromCli = false;
		activeSessionId = undefined;
		const current = new MissionController();
		controller = current;
		app.setBusy(true, `working on: ${missionGoal}`);
		app.setCost(0, config.budget.usd);
		try {
			const result = await executeMission(cli, config, workspace, missionGoal, {
				controller: current,
				autoImprove: modes.begin(missionGoal),
				onLive: (next) => {
					live = next;
				},
				cheeringGoal,
				workerGuidance: skills.context(),
				restoredSession,
				resumeCheckpoint,
				onSessionSaved: (meta) => {
					activeSessionId = meta.sessionId;
					app.view.sessionLabel = formatSessionBadge(meta);
					app.tui.requestRender();
				},
				onCost: (usd) => app.setCost(usd, config.budget.usd),
				onModel: (model) => {
					app.view.model = model;
				},
				emit: (event) => app.apply(event),
				ask: (question, options) => app.ask(question, options, current.signal),
				requestNetwork: (command) => askNetwork(app, command, current.signal),
				onPermission: (request, decision) => app.permit(permissionLabel(request), decision.reason, current.signal),
			});
			lastProof = result.proofPath ? relative(workspace, result.proofPath) : undefined;
			app.setCost(result.proof.cost.usd);
			exitCode = result.finalState === "passed" || result.proof.review ? 0 : 1;
			if (lastProof && !result.proof.review) app.note(`/proof · ${lastProof}`);
		} catch (error) {
			app.setBusy(false, `error: ${(error as Error).message}`);
			app.note(`mission failed to run: ${(error as Error).message}`);
			exitCode = 1;
		} finally {
			modes.finish();
			if (controller === current) controller = undefined;
		}
	};
	announceAccess(app, cli, config);
	app.start();
	if (initial.resumeId) void sessions.pickAndResume(initial.resumeId, initial.source);
	else if (goal) void start(goal, initial.cheering);
	else if (cli.values.resume === true) void sessions.pickAndResume();
	const code = await done;
	controller?.cancel();
	await activeRun;
	app.stop();
	if (switchToQuickSessionId)
		return quickMode(handoffCli(cli, skills.selected()), config, workspace, switchToQuickSessionId);
	return code;
}

async function quickMode(
	cli: Cli,
	config: BedrockConfig,
	workspace: string,
	initialResumeId?: string,
): Promise<number> {
	const prompt = [cli.positionals.join(" "), str(cli.values.goal) ?? ""].join(" ").trim();
	const resumeLatest = !initialResumeId && cli.values.resume === true && prompt.length > 0;
	const latest = resumeLatest ? listProjectSessions(workspace).find((entry) => entry.kind === "quick") : undefined;
	const models = providerModels();
	let handoff: { goal: string } | { resumeId: string; source: "resume" | "fork" } | undefined;
	let selectedSkills: string[] = [];
	const runtime = createRuntime({ config, workspace, autonomous: !wantsTui(cli), models });
	try {
		if (!wantsTui(cli)) {
			if (prompt.length === 0) {
				process.stderr.write('quick mode needs a prompt: bedrock quick "fix the failing test"\n');
				return 2;
			}
			let interrupted = false;
			let active: QuickSession | undefined;
			const stopWatching = watchInterrupt(() => {
				interrupted = true;
				active?.abort();
			});
			try {
				const emit = cli.values.json ? jsonEmitter() : proseEmitter();
				await prepareAi(runtime.ai, runtime.scripted, (text) => process.stderr.write(`${text}\n`));
				const startedAt = new Date().toISOString();
				const resumedPayload = latest ? loadGlobalSession(workspace, latest.sessionId) : undefined;
				const session = new QuickSession({
					ai: runtime.ai,
					workspace,
					sandbox: runtime.sandbox,
					artifacts: runtime.artifacts,
					edits: [config.edits.default],
					web: cli.web,
					sessionId: (resumedPayload?.meta.sessionId as Id<"session"> | undefined) ?? runtime.sessionId,
					initialMessages: resumedPayload?.messages,
					live: new LiveSession(resumedPayload?.live),
					compactUntil: resumedPayload?.compactUntil,
					onEvent: emit,
					systemPrompt: quickPrompt(skillContext(list(cli.values.skill) ?? [], undefined, workspace)),
				});
				active = session;
				if (interrupted) return 130;
				await session.send(prompt);
				const status = interrupted ? "cancelled" : session.lastTurnStatus;
				const model = runtime.ai.resolve("worker").model;
				saveGlobalSession({
					meta: {
						sessionId: session.sessionId,
						kind: "quick",
						workspace,
						title: resumedPayload?.meta.title ?? prompt,
						createdAt: resumedPayload?.meta.createdAt ?? startedAt,
						updatedAt: new Date().toISOString(),
						model: `${model.provider}/${model.id}`,
						turns: (resumedPayload?.meta.turns ?? 0) + 1,
						costUsd: (resumedPayload?.meta.costUsd ?? 0) + runtime.ai.cost.usd,
						status,
						parentSessionId: resumedPayload?.meta.parentSessionId,
						forkedFromMessages: resumedPayload?.meta.forkedFromMessages,
					},
					messages: session.exportMessages() as unknown as ReadonlyArray<Record<string, unknown>>,
					compactUntil: session.context.compactUntil,
					live: session.live.snapshot(),
				});
				process.stdout.write("\n");
				return status === "cancelled" ? 130 : status === "failed" ? 1 : 0;
			} catch (error) {
				if (interrupted) return 130;
				throw error;
			} finally {
				stopWatching();
				await active?.close();
			}
		}
		let finished: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			finished = resolve;
		});
		let session: QuickSession | undefined;
		const closing = new Set<Promise<void>>();
		const retireSession = () => {
			if (!session) return;
			const pending = session.close().finally(() => closing.delete(pending));
			closing.add(pending);
		};
		let pendingMessages: QuickSessionOptions["initialMessages"];
		let pendingContext: ChatContext | undefined;
		let live = new LiveSession();
		let lastStatus: GlobalSessionStatus = "active";
		let lastGuidance = "";
		let sending = false;
		let accessChanged = false;
		let turnGeneration = 0;
		let activeSessionId: string = runtime.sessionId;
		let activeTitle = "";
		let origin: GlobalSessionMeta | undefined;
		// Runtime spend spans chats. Charge only the delta since this chat was selected.
		let startingSpend = runtime.ai.cost.usd;
		const chatCost = () => (origin?.costUsd ?? 0) + Math.max(0, runtime.ai.cost.usd - startingSpend);
		let createdAt = new Date().toISOString();
		let turns = 0;
		const persistQuick = (status: GlobalSessionStatus) => {
			if (!session && !pendingContext) return;
			lastStatus = status;
			try {
				saveGlobalSession({
					meta: {
						sessionId: activeSessionId,
						kind: "quick",
						workspace,
						title: activeTitle || "quick chat",
						createdAt,
						updatedAt: new Date().toISOString(),
						model: app.view.model,
						turns,
						costUsd: chatCost(),
						status,
						parentSessionId: origin?.parentSessionId,
						forkedFromMessages: origin?.forkedFromMessages,
					},
					messages: (session?.exportMessages() ?? pendingMessages) as ReadonlyArray<Record<string, unknown>>,
					compactUntil: (session?.context ?? pendingContext)?.compactUntil,
					live: live.snapshot(),
				});
			} catch (error) {
				app.note(`Could not save this Quick turn. ${(error as Error).message}`);
			}
		};
		const app: MissionApp = new MissionApp({
			layout: "chat",
			history: loadHistory(),
			onHistory: appendHistory,
			onSubmit: (text) => {
				if (!account.pending) void send(text);
			},
			onSideChat: (question) => sideChat.ask(question),
			onInterrupt: () => {
				account.cancel();
				sideChat.cancel();
				turnGeneration += 1;
				session?.abort();
			},
			onQuit: () => {
				account.cancel();
				sideChat.cancel();
				turnGeneration += 1;
				if (session?.busy) persistQuick("cancelled");
				session?.abort();
				finished();
			},
			onCommand: (command, args) =>
				modes.command(command, args) ||
				accessCommand(app, config, workspace, command, args, {
					sandbox: runtime.sandbox,
					restart() {
						runtime.sandbox = new Sandbox({
							...runtime.sandbox.config,
							preset: config.permissions,
							network: config.network,
						});
						retireSession();
						accessChanged = true;
					},
				}) ||
				btwCommand(app, command, args, async () => {
					await prepareAi(runtime.ai, runtime.scripted);
					return runtime.ai;
				}) ||
				account.command(command, args) ||
				skills.command(command, args) ||
				sessions.command(command, args) ||
				(command === "jobs" && showJobs(app, session ? [session.jobs] : [], args)) ||
				(command === "extensions" && showExtensions(app, live, workspace, config, args)) ||
				contextCommand(
					app,
					command,
					args,
					() => {
						const context = session?.context ?? pendingContext;
						return context ? [context] : [];
					},
					() => {
						if (!sending) persistQuick(lastStatus);
					},
				) ||
				missionCommand(app, command, args, {
					workspace,
					strictGate: Boolean(
						cli.values["strict-gate"] || cli.values.commit || cli.values.pr || cli.values["auto-merge"],
					),
					checks: list(cli.values.gate),
					start:
						command === "cheering-goal"
							? (goal) => {
									sideChat.cancel();
									handoff = { goal };
									finished();
								}
							: undefined,
				}),
		});
		const account = tuiAccount(app, providerModels(), workerSelection(cli, config, workspace));
		const sideChat = createSideChat(app, async () => {
			await prepareAi(runtime.ai, runtime.scripted);
			return runtime.ai;
		});
		const skills = tuiSkills(app, workspace, list(cli.values.skill) ?? []);
		const newSession = (
			guidance: string,
			sessionId: Id<"session"> = activeSessionId as Id<"session">,
			initialMessages?: QuickSessionOptions["initialMessages"],
			compactUntil?: number,
		) =>
			new QuickSession({
				ai: runtime.ai,
				workspace,
				sandbox: runtime.sandbox,
				artifacts: runtime.artifacts,
				edits: [config.edits.default],
				web: cli.web,
				sessionId,
				initialMessages,
				live,
				compactUntil,
				systemPrompt: quickPrompt(guidance),
				onEvent: (event) => {
					app.setCost(chatCost());
					app.apply(event);
				},
				ask: (question, options) => app.ask(question, options),
				requestNetwork: async (command) => {
					const granted = await askNetwork(app, command);
					if (granted) {
						config.network = "all";
						displayAccess(app, config);
					}
					return granted;
				},
				onPermission: (request, decision) => app.permit(permissionLabel(request), decision.reason),
			});
		const sessions = tuiSessions({
			app,
			workspace,
			current: () => (session || origin ? { sessionId: activeSessionId } : undefined),
			onRestore: (payload, source) => {
				if (payload.meta.kind === "mission") {
					sideChat.cancel();
					handoff = { resumeId: payload.meta.sessionId, source };
					finished();
					return;
				}
				const liveFork = source === "fork" && payload.meta.parentSessionId === activeSessionId;
				origin = payload.meta;
				lastStatus = origin.status;
				startingSpend = runtime.ai.cost.usd;
				activeSessionId = origin.sessionId;
				activeTitle = origin.title;
				createdAt = origin.createdAt;
				turns = origin.turns;
				app.setCost(chatCost());
				if (liveFork && session) {
					session.rebindSession(activeSessionId as Id<"session">);
					app.view.sessionLabel = formatSessionBadge(origin);
					app.tui.requestRender();
					return;
				}
				// Browsing a session must work offline. Bind the model only when the user sends a prompt.
				retireSession();
				session = undefined;
				live = new LiveSession(payload.live);
				const transcript = payload.fullTranscript ?? payload.transcript;
				pendingMessages =
					payload.messages.length > 0
						? payload.messages
						: transcript.length > 0
							? [
									{
										role: "user",
										content: `Restored context from session ${payload.meta.sessionId} (${payload.meta.title}):\n${transcript.join("\n")}`,
										timestamp: Date.now(),
									},
								]
							: undefined;
				replaySessionTranscript(app, payload);
				app.setCost(chatCost());
				let budget: number | undefined;
				try {
					const model = runtime.ai.resolve("worker").model;
					if (model.contextWindow) budget = Math.floor(model.contextWindow * 0.6);
				} catch {
					// Session browsing and manual compaction also work offline.
				}
				pendingContext = restoredChatContext(pendingMessages ?? [], payload.compactUntil, budget);
				app.view.contextLabel = contextLabel(pendingContext.inspect());
			},
		});
		const modes = tuiModes(app, config, models, {
			submit: (goal) => void send(goal),
			stop: () => {
				turnGeneration++;
				session?.abort();
			},
			sandbox: () => runtime.sandbox,
			checkpoint: () => persistQuick("active"),
			effort: (value) => {
				runtime.ai.config.roles.roles.worker = { ...runtime.ai.config.roles.roles.worker, effort: value };
				if (session) session.agent.state.thinkingLevel = value;
			},
		});
		const send = async (text: string) => {
			// The editor marks the view busy before dispatching the first prompt.
			if (sending) {
				if (session?.busy) await session.send(text);
				return;
			}
			sending = true;
			app.setBusy(true, "thinking…");
			const generation = ++turnGeneration;
			const loop = modes.begin(text);
			try {
				await prepareAi(runtime.ai, runtime.scripted, (text) => app.note(text));
				if (generation !== turnGeneration) return;
				const model = runtime.ai.resolve("worker").model;
				app.view.model = `${model.provider}/${model.id}`;
				const guidance = skills.context();
				const previous = session?.agent.state.model;
				let carryMessages = pendingMessages;
				let compactUntil = (session?.context ?? pendingContext)?.compactUntil;
				if (previous && (previous.provider !== model.provider || previous.id !== model.id)) {
					app.note(`Starting a fresh chat for ${model.provider}/${model.id}; previous messages won't be sent.`);
					activeSessionId = createId("session");
					origin = undefined;
					startingSpend = runtime.ai.cost.usd;
					app.view.sessionLabel = formatSessionBadge({ sessionId: activeSessionId });
					activeTitle = text;
					createdAt = new Date().toISOString();
					turns = 0;
					compactUntil = undefined;
					live = new LiveSession();
					await session?.close();
					session = undefined;
				} else if (session && (accessChanged || guidance !== lastGuidance)) {
					if (guidance !== lastGuidance) app.note("Applying updated skill selection to conversation.");
					carryMessages = session.exportMessages();
					await session.close();
					session = undefined;
				}
				if (generation !== turnGeneration) return;
				session ??= newSession(guidance, activeSessionId as Id<"session">, carryMessages, compactUntil);
				pendingContext = undefined;
				pendingMessages = undefined;
				accessChanged = false;
				lastGuidance = guidance;
				if (!activeTitle) activeTitle = text;
				session.autoImprove = loop;
				await session.send(text);
				turns += 1;
				const status = generation === turnGeneration ? session.lastTurnStatus : "cancelled";
				persistQuick(status);
				app.view.contextLabel = contextLabel(session.context.inspect());
			} catch (error) {
				app.note((error as Error).message);
			} finally {
				if (session) session.autoImprove = undefined;
				modes.finish();
				sending = false;
				app.setCost(chatCost());
				const status =
					generation !== turnGeneration
						? "interrupted · type another prompt"
						: session?.lastTurnStatus === "failed"
							? "response incomplete · retry or /model"
							: "ready · /help";
				app.setBusy(false, status);
			}
		};
		app.view.goal = "quick";
		app.view.sessionLabel = formatSessionBadge({ sessionId: activeSessionId });
		announceAccess(app, cli, config);
		app.start();
		if (runtime.scripted) app.note(`scripted model from ${runtime.scripted} (no real provider)`);
		if (initialResumeId) void sessions.pickAndResume(initialResumeId);
		else if (prompt.length > 0) {
			if (latest) await sessions.pickAndResume(latest.sessionId);
			app.editor.onSubmit?.(prompt);
		} else if (cli.values.resume === true) void sessions.pickAndResume();
		await done;
		retireSession();
		await Promise.all(closing);
		selectedSkills = skills.selected();
		app.stop();
	} finally {
		runtime.close();
	}
	if (handoff) {
		const next = handoffCli(cli, selectedSkills);
		if ("resumeId" in handoff) return missionMode(next, config, workspace, undefined, handoff);
		return missionMode(next, config, workspace, handoff.goal, { cheering: true });
	}
	return 0;
}

/** Tells the human what the agent may touch, once, at startup. */
function announceAccess(app: MissionApp, cli: Cli, config: BedrockConfig): void {
	app.view.model ??=
		config.roles.roles.worker?.model ?? (config.roles.default ? `auto (${config.roles.default})` : undefined);
	app.view.relentless = Boolean(cli.relentless);
	app.view.web = cli.web
		? `search${cli.web.hosts?.length ? ` + fetch + browser ${cli.web.hosts.includes("*") ? "any public host" : cli.web.hosts.join(", ")}` : ""}`
		: "off";
	app.setAllowAll(config.permissions === "yolo");
	displayAccess(app, config);
}

/** Asks once whether a command that hit the sandboxed network may use it. */
function askNetwork(app: MissionApp, command: string, signal?: AbortSignal): Promise<boolean> {
	return app.permit("network access", `a command needs the internet: ${command.slice(0, 100)}`, signal);
}

function quickPrompt(guidance: string): string {
	return guidance ? `${QUICK_SYSTEM_PROMPT}\n\n${guidance}` : QUICK_SYSTEM_PROMPT;
}

function permissionLabel(request: PermissionRequest): string {
	const target = request.args?.query ?? request.args?.url;
	if (request.tool === "browser") return `browser ${request.args?.action} on ${request.hosts?.[0] ?? "offline HTML"}`;
	if (request.hosts?.length && typeof target === "string")
		return `${request.tool} to ${request.hosts.join(", ")}: ${target}`;
	return request.command ?? request.tool;
}

async function gateMode(cli: Cli, config: BedrockConfig, workspace: string): Promise<number> {
	const runtime = createRuntime({ config, workspace, autonomous: true });
	const mission = newMission(runtime, config, workspace, str(cli.values.goal) ?? "gate check", list(cli.values.gate));
	const report = scout({ workspace, mission, probes: "none" });
	const gate = compileGate(mission, report, { userCommands: list(cli.values.gate) });
	process.stdout.write(`Gate ${shortId(gate.id)}: ${gate.rationale}\n`);
	for (const check of gate.checks) process.stdout.write(`- [${check.kind}] ${check.name}: ${check.command}\n`);
	const result = runGate({
		gate,
		workspace,
		includeHoldout: true,
		artifacts: runtime.artifacts,
		baseCommit: mission.baseCommit,
	});
	process.stdout.write(`\n${describeResult(result)}\n`);
	runtime.close();
	return result.passed ? 0 : 1;
}

async function modelsMode(cli: Cli): Promise<number> {
	const catalog = providerModels();
	const query = cli.positionals.join(" ").toLowerCase();
	const provider = query.split("/")[0];
	const local = isLocalProvider(provider) ? provider : undefined;
	await refreshModelCatalog(catalog, {
		providers: local ? [local] : undefined,
		note: (text) => process.stderr.write(`${text}\n`),
	});
	const models = catalog
		.getModels(local)
		.filter((model) => query.length === 0 || `${model.provider}/${model.id}`.toLowerCase().includes(query))
		.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
	if (models.length === 0) {
		process.stdout.write(`no models matched "${query}"\n`);
		return 1;
	}
	for (const model of models) {
		const cost = isLocalProvider(model.provider)
			? "local"
			: hasUnknownPricing(model)
				? "pricing unknown"
				: `$${model.cost.input}/$${model.cost.output} per Mtok`;
		process.stdout.write(
			`${model.provider}/${model.id}  ${model.contextWindow ? `${Math.round(model.contextWindow / 1000)}k ctx` : ""} ${cost}\n`,
		);
	}
	return 0;
}

function sessionsMode(cli: Cli, config: BedrockConfig, workspace: string): number {
	const global = cli.values.all === true ? listAllGlobalSessions() : listProjectSessions(workspace);
	const daemon = recoverSessions(config.stateDir);
	if (global.length === 0 && daemon.length === 0) {
		process.stdout.write("no recorded sessions\n");
		return 0;
	}
	for (const s of global) {
		const forkTag = s.parentSessionId ? ` fork:${s.parentSessionId.slice(0, 10)}` : "";
		process.stdout.write(
			`${s.sessionId}  ${s.kind.padEnd(7)}  ${s.status.padEnd(10)}  ${`${s.turns}t`.padStart(4)}  ${formatSessionAge(s.updatedAt).padEnd(8)}  ${s.title}${forkTag}\n`,
		);
	}
	for (const session of daemon) {
		const state = session.interrupted ? "INTERRUPTED" : "finished";
		process.stdout.write(
			`${session.sessionId}  daemon   ${state.padEnd(10)}  ${String(session.events).padStart(4)}e  last phase: ${session.lastPhase ?? "-"}\n`,
		);
	}
	return 0;
}

function forkMode(cli: Cli, workspace: string): number {
	const target = cli.positionals[0] ?? listProjectSessions(workspace)[0]?.sessionId;
	if (!target) {
		process.stderr.write("no sessions found in ~/.sessions for this directory\n");
		return 1;
	}
	const title = str(cli.values.goal);
	const forked = forkGlobalSession(workspace, target, { title });
	if (!forked) {
		process.stderr.write(`session not found: ${target}\n`);
		return 1;
	}
	process.stdout.write(`forked ${forked.meta.sessionId} from ${forked.meta.parentSessionId}\n`);
	return 0;
}

function proofMode(cli: Cli, config: BedrockConfig): number {
	const missions = join(config.stateDir, "missions");
	if (!existsSync(missions)) {
		process.stderr.write("no proofs yet\n");
		return 1;
	}
	const wanted = cli.positionals[0];
	const dirs = readdirSync(missions)
		.filter((name) => existsSync(join(missions, name, "proof.md")))
		.sort(
			(a, b) => statSync(join(missions, b, "proof.md")).mtimeMs - statSync(join(missions, a, "proof.md")).mtimeMs,
		);
	const chosen = wanted ? dirs.find((name) => name.startsWith(wanted)) : dirs[0];
	if (!chosen) {
		process.stderr.write(wanted ? `no proof for ${wanted}\n` : "no proofs yet\n");
		return 1;
	}
	process.stdout.write(readFileSync(join(missions, chosen, "proof.md"), "utf8"));
	return 0;
}

async function labMode(cli: Cli, config: BedrockConfig, workspace: string): Promise<number> {
	const [sub, target] = cli.positionals;
	const runsDir = join(config.stateDir, "lab", "runs");
	if (sub === "runs") {
		let invalid = 0;
		const skipped = (id: string, message: string) => {
			invalid++;
			process.stderr.write(`skipped lab run ${id}: ${message}\n`);
		};
		const runs = listRuns(runsDir, skipped);
		const pending = listPendingRuns(runsDir, skipped);
		if (!runs.length && !pending.length)
			process.stdout.write(invalid ? "no readable lab runs\n" : "no lab runs yet\n");
		for (const item of pending)
			process.stdout.write(
				`partial  ${item.runId}  ${item.startedAt}  ${item.reusable}/${item.total} reusable  no score\n`,
			);
		for (const run of runs) process.stdout.write(`${run.runId}  ${run.finishedAt}\n${reportRun(run)}\n\n`);
		return invalid ? 2 : 0;
	}
	if (sub === "compare") {
		const candidate = cli.positionals[2];
		if (!target || !candidate || cli.positionals.length !== 3) {
			process.stderr.write("usage: bedrock lab compare <before-run-id> <after-run-id>\n");
			return 2;
		}
		const report = compareRuns(loadRunById(runsDir, target), loadRunById(runsDir, candidate));
		process.stdout.write(`${target} → ${candidate}\n${reportComparison(report)}\n`);
		return 0;
	}
	if (sub === "replay") {
		if (!target || cli.positionals.length !== 2) {
			process.stderr.write("usage: bedrock lab replay <plan.json>\n");
			return 2;
		}
		try {
			const result = await replayEvolution(JSON.parse(readFileSync(target, "utf8")), runsDir);
			for (const entry of result.archive) {
				const held = entry.holdout;
				const warning = held?.falseCompletionRate
					? `  false completion ${(held.falseCompletionRate * 100).toFixed(1)}%`
					: "";
				const promotion = held?.runId ? `  promotion ${held.runId}` : "";
				process.stdout.write(`${entry.variant.id}  search ${entry.runId}${promotion}${warning}\n`);
			}
			process.stdout.write(`${result.log.join("\n")}\n`);
			return result.promoted ? 0 : 1;
		} catch (error) {
			process.stderr.write(`bedrock lab replay: ${error instanceof Error ? error.message : String(error)}\n`);
			return 2;
		}
	}
	if (sub === "tb") {
		if (!target) {
			process.stderr.write("usage: bedrock lab tb <terminal-bench tasks dir>\n");
			return 2;
		}
		const tasks = loadTerminalBenchTasks(target, { tags: str(cli.values.tags)?.split(",") });
		for (const task of tasks) process.stdout.write(`${task.id.padEnd(40)} ${(task.tags ?? []).join(",")}\n`);
		process.stdout.write(`${tasks.length} tasks (they run inside their Docker images; use --isolation container)\n`);
		return 0;
	}
	if (
		(sub !== "run" && sub !== "resume") ||
		(sub === "run" && cli.positionals.length > 2) ||
		(sub === "resume" && (!target || cli.positionals.length > 3 || cli.values.resume !== undefined))
	) {
		process.stderr.write(
			"usage: bedrock lab run [suite.json] [--resume] | bedrock lab resume <id> [suite.json] | bedrock lab runs | bedrock lab compare <before> <after> | bedrock lab replay <plan.json> | bedrock lab tb <dir>\n",
		);
		return 2;
	}
	const resume = sub === "resume" ? target : cli.values.resume === true;
	const suitePath =
		(sub === "resume" ? cli.positionals[2] : target) ?? join(workspace, "evals", "bedrock-hard", "suite.json");
	if (!existsSync(suitePath)) {
		process.stderr.write(`no suite at ${suitePath}\n`);
		return 2;
	}
	const suite = loadSuite(suitePath);
	let limits: ReturnType<typeof resolveLabLimits>;
	try {
		limits = resolveLabLimits(config, {
			attempts: number(cli.values.attempts),
			turnCap: number(cli.values.turns),
			maxAttempts: number(cli.values["max-attempts"]) ?? (cli.longHorizon ? 1000 : 6),
		});
	} catch (error) {
		process.stderr.write(`bedrock lab ${sub}: ${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}
	const probe = createRuntime({
		config: {
			...config,
			web: cli.values.web === false ? "off" : cli.values.web === true ? "full" : config.web,
			loop: { ...config.loop, workerTurnCap: limits.turnCap },
		},
		workspace,
		autonomous: true,
	});
	const models = probe.ai.models;
	const scripted = probe.scripted;
	probe.close();
	const available = scripted
		? ["script"]
		: await prepareCatalog(probe.ai, (text) => process.stderr.write(`${text}\n`));
	const { model, effort, fallbacks } = probe.ai.resolve("worker");
	const script = scripted ? loadScript(scripted) : undefined;
	// Fingerprint the resolved worker and replay contents. Provider objects can
	// carry paths and credentials. The faux provider randomizes its API ID.
	const runnerId = createHash("sha256")
		.update(
			JSON.stringify({
				version: VERSION,
				available,
				provider: model.provider,
				id: model.id,
				api: script ? undefined : model.api,
				cost: model.cost,
				context: model.contextWindow,
				maxTokens: model.maxTokens,
				effort,
				fallbacks,
				requested: str(cli.values.model),
				script,
			}),
		)
		.update(script ? installScript.toString() : prepareCatalog.toString())
		.digest("hex");
	const effective = probe.config;
	if (scripted) {
		effective.loop.advisor = false;
		effective.loop.redTeam = false;
	}
	const run = await runSuite({
		suite,
		config: effective,
		checkpoint: {
			runsDir,
			runnerId,
			resume,
			onOpen: ({ runId, reusable, total }) => {
				process.stderr.write(
					resume
						? `  · resumed ${runId} · ${reusable}/${total} attempts reused\n`
						: `  · checkpoint ${runId} · ${total} attempts · repeat with --resume after interruption\n`,
				);
			},
		},
		attempts: limits.attempts,
		tags: str(cli.values.tags)?.split(","),
		runner: createMissionRunner({
			makeAi: (taskConfig) => {
				// Each replay starts at step one, including repeat attempts of the same task.
				const replay = script ? providerModels() : undefined;
				if (script && replay) installScript(replay, taskConfig, structuredClone(script));
				const ai = new Ai({ config: taskConfig, models: replay ?? models });
				ai.setAvailableProviders(available);
				return ai;
			},
			maxAttempts: limits.maxAttempts,
			features: {
				modelPlanning: !scripted,
				pinnedModel: Boolean(str(cli.values.model) || effective.roles.roles.worker?.model),
				advisor: effective.loop.advisor,
				redTeam: effective.loop.redTeam,
				web: cli.web,
				edits: [config.edits.default],
			},
			onEvent: (event) => {
				if (event.type === "notice" || event.type === "budget_decision" || event.type === "mission_finish")
					process.stderr.write(
						`  · ${event.type === "notice" ? event.text : event.type === "budget_decision" ? `budget: ${event.decision.action} (${event.decision.reason})` : `finished: ${event.finalState}`}\n`,
					);
			},
		}),
		onAttempt: (attempt) => {
			const evaluation = attempt.evaluation;
			const kind = evaluation?.kind === "visible-replay" ? "visible replay" : "holdout";
			const verdict = (evaluation?.passed ?? attempt.holdoutPassed) ? "pass" : "FAIL";
			const result = attempt.error === undefined ? `${kind} ${verdict}` : `runner error: ${attempt.error}`;
			process.stdout.write(
				`${attempt.taskId.padEnd(28)} ${attempt.finalState.padEnd(10)} ${result}  ${formatLabCost(attempt.costUsd)}\n`,
			);
		},
	}).catch((error: unknown) => {
		process.stderr.write(`bedrock lab ${sub}: ${error instanceof Error ? error.message : String(error)}\n`);
		return undefined;
	});
	if (!run) return 2;
	const dir = join(runsDir, run.runId);
	process.stdout.write(`\n${reportRun(run)}\nsaved: ${dir}\n`);
	if (run.attempts.some((result) => result.error !== undefined) || run.observerErrors?.length) return 2;
	return run.metrics.solved === run.metrics.tasks && run.metrics.falseCompletionRate === 0 ? 0 : 1;
}

main()
	.then((code) => process.exit(code))
	.catch((error: unknown) => {
		process.stderr.write(`bedrock: ${(error as Error).message}\n`);
		process.exit(1);
	});
