// @bedrock/cli: shared runtime wiring for every mode.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	Ai,
	configuredProviders,
	defaultAuthPath,
	enableModelDiscovery,
	FileCredentialStore,
	hasUnknownPricing,
	isLocalProvider,
	refreshModelCatalog,
	registerLocalProviders,
} from "@bedrock/ai";
import { ArtifactStore, EventLog } from "@bedrock/context";
import { Ledger } from "@bedrock/ledger";
import { type BedrockConfig, createId, type Id } from "@bedrock/protocol";
import { FileAuditLog, Sandbox } from "@bedrock/sandbox";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { installScript, loadScript } from "./scripted.ts";

export interface Runtime {
	config: BedrockConfig;
	ai: Ai;
	ledger: Ledger;
	artifacts: ArtifactStore;
	sandbox: Sandbox;
	eventLog: EventLog;
	audit: FileAuditLog;
	missionId: Id<"mission">;
	sessionId: Id<"session">;
	/** Set when BEDROCK_SCRIPT replaced the real models. */
	scripted?: string;
	close(): void;
}

export interface RuntimeOptions {
	config: BedrockConfig;
	workspace: string;
	/** A protected CLI run must still ask for approval or deny if nobody can answer. */
	autonomous: boolean;
	models?: ReturnType<typeof builtinModels>;
}

export function providerModels() {
	const models = builtinModels({ credentials: new FileCredentialStore() });
	enableModelDiscovery(models);
	registerLocalProviders(models);
	return models;
}

/** A script must stay offline even if a role runs out of responses and requests a fallback. */
export function createAi(config: BedrockConfig, models: ReturnType<typeof providerModels>, scriptPath?: string): Ai {
	if (!scriptPath) return new Ai({ config, models });
	const scripted = structuredClone(config);
	installScript(models, scripted, loadScript(scriptPath));
	const ai = new Ai({ config: scripted, models });
	ai.setAvailableProviders(["script"]);
	return ai;
}

/** Only explicitly assigned local providers participate in discovery. */
export async function prepareCatalog(ai: Ai, note?: (text: string) => void): Promise<string[]> {
	const { roles } = ai.config;
	const selected = new Set(Object.values(roles.roles).map((role) => (role.model ?? roles.default).split("/")[0]));
	const needsRemote = [...selected].some((provider) => !isLocalProvider(provider));
	const providers = ai.models
		.getProviders()
		.map(({ id }) => id)
		.filter((id) => (isLocalProvider(id) ? selected.has(id) : needsRemote));
	await refreshModelCatalog(ai.models, { providers, note });
	const available = needsRemote
		? await configuredProviders(ai.models)
		: providers.filter((id) => ai.models.getModels(id).length > 0);
	ai.setAvailableProviders(available);
	return available;
}

/** Resolve provider availability before the first model request, not when opening the UI. */
export async function prepareAi(ai: Ai, scripted?: string, note?: (text: string) => void): Promise<void> {
	if (!scripted) await prepareCatalog(ai, note);
	const { model } = ai.resolve("worker");
	if (hasUnknownPricing(model))
		note?.(
			`${model.provider}/${model.id}: pricing metadata is unavailable. The dollar estimate and budget cannot account for these calls.`,
		);
}

/** Prevents credential files from entering a workspace snapshot or bind mount. */
export function assertExternalAuth(workspace: string, authPath = defaultAuthPath()): void {
	const canonical = (path: string): string => {
		if (existsSync(path)) return realpathSync(path);
		const parent = dirname(path);
		return parent === path ? path : join(canonical(parent), basename(path));
	};
	const authPaths = [authPath, canonical(authPath), canonical(dirname(authPath))];
	for (const root of [workspace, canonical(workspace)]) {
		for (const path of authPaths) {
			const rel = relative(root, path);
			if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
				throw new Error(
					"Bedrock's auth store must be outside the workspace; set BEDROCK_HOME to a private external directory",
				);
		}
	}
}

/**
 * Builds the objects a mode needs. State lives under `<workspace>/.bedrock`:
 * the ledger is SQLite, the event log JSONL, artifacts content-addressed, and the
 * audit log append-only.
 */
export function createRuntime(options: RuntimeOptions): Runtime {
	const authPath = defaultAuthPath();
	assertExternalAuth(options.workspace, authPath);
	const stateDir = options.config.stateDir;
	mkdirSync(stateDir, { recursive: true });
	const sessionId = createId("session");
	const missionId = createId("mission");
	const ledger = new Ledger({ path: join(stateDir, "ledger.sqlite") });
	const artifacts = new ArtifactStore({ kind: "file", root: join(stateDir, "artifacts") });
	const audit = new FileAuditLog(join(stateDir, "audit.jsonl"));
	const eventLog = new EventLog({ sessionId, path: join(stateDir, "sessions", `${sessionId}.jsonl`) });
	const sandbox = new Sandbox({
		workspace: options.workspace,
		preset: options.config.permissions,
		autonomous: options.autonomous && options.config.permissions === "yolo",
		containerImage: options.config.isolation === "container" ? options.config.containerImage : undefined,
		hostWorkspace: options.workspace,
		network: options.config.network ?? "none",
		privatePaths: [authPath, `${authPath}.lock`],
		audit,
	});
	const models = options.models ?? providerModels();
	const scriptPath = process.env.BEDROCK_SCRIPT;
	const ai = createAi(options.config, models, scriptPath);
	const config = ai.config;
	excludeStateDir(options.workspace, stateDir);
	return {
		config,
		ai,
		ledger,
		artifacts,
		sandbox,
		eventLog,
		audit,
		missionId,
		sessionId,
		scripted: scriptPath,
		close: () => ledger.close(),
	};
}

/**
 * Keeps `.bedrock/` out of the user's git status by adding it to the local,
 * uncommitted `.git/info/exclude` (never to a tracked .gitignore).
 */
export function excludeStateDir(workspace: string, stateDir: string): void {
	const local = relative(workspace, stateDir);
	if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local) || /[\r\n]/.test(local)) return;
	const paths = spawnSync("git", ["rev-parse", "--git-common-dir", "--show-prefix"], {
		cwd: workspace,
		encoding: "utf8",
	});
	if (paths.status !== 0) return;
	// Git anchors info/exclude patterns at the checkout root, even from nested workspaces.
	const lines = paths.stdout.split("\n");
	const [commonDir, prefix] = lines;
	if (!commonDir || lines.length !== 3 || paths.stdout.includes("\r")) return;
	const dir = local.split(sep).join("/");
	const ignored = spawnSync("git", ["check-ignore", "-q", "--", `./${dir}/`], { cwd: workspace });
	if (ignored.status !== 1) return;
	const literal = (prefix + dir).replace(/[\\*?[\]]/g, "\\$&");
	const pattern = `/${literal}/`;
	const exclude = resolve(workspace, commonDir, "info", "exclude");
	const existing = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
	if (existing.split(/\r?\n/).includes(pattern)) return;
	mkdirSync(dirname(exclude), { recursive: true });
	appendFileSync(exclude, `${existing.endsWith("\n") || existing.length === 0 ? "" : "\n"}${pattern}\n`);
}

/** True when the process can talk to a human (a TTY on stdin). */
export function isInteractive(): boolean {
	return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Reads one line from stdin; resolves undefined on EOF or in non-interactive runs. */
export async function readLine(prompt: string, signal?: AbortSignal): Promise<string | undefined> {
	if (!isInteractive() || signal?.aborted) return undefined;
	process.stdout.write(prompt);
	return new Promise((resolve) => {
		const cancel = () => onData("");
		const onData = (chunk: Buffer | string) => {
			signal?.removeEventListener("abort", cancel);
			process.stdin.off("data", onData);
			process.stdin.pause();
			const value = chunk.toString().trim();
			resolve(value.length > 0 ? value : undefined);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		process.stdin.resume();
		process.stdin.once("data", onData);
	});
}
