// @bedrock/cli: configuration loading and merging.
//
// Precedence: built-in defaults < ~/.bedrock/config.yml < .bedrock/config.yml < /sandbox <
// command-line flags. Unknown keys are reported, not ignored, so a typo does not
// silently disable a guard.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultAuthPath } from "@bedrock/ai";
import {
	type BedrockConfig,
	type BudgetLimits,
	defaultConfig,
	type LoopConfig,
	type ModelRef,
	ROLES,
	type Role,
	type RolesConfig,
} from "@bedrock/protocol";
import { parse as parseYaml } from "yaml";
import { sandboxPreferencePath, savedModel, savedSandbox, viewSettings } from "./settings.ts";
import { isEffort } from "./tui-effort.ts";

export interface LoadedConfig {
	config: BedrockConfig;
	sources: string[];
	warnings: string[];
}

function readYaml(path: string): { value: Record<string, unknown>; error?: string } | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = parseYaml(readFileSync(path, "utf8")) as unknown;
		if (parsed === null || typeof parsed !== "object")
			return { value: {}, error: `${path}: expected a YAML mapping` };
		return { value: parsed as Record<string, unknown> };
	} catch (error) {
		return { value: {}, error: `${path}: ${(error as Error).message}` };
	}
}

const KNOWN_KEYS = new Set([
	"roles",
	"loop",
	"budget",
	"edits",
	"permissions",
	"sandbox",
	"isolation",
	"memory",
	"containerImage",
	"network",
	"web",
	"stateDir",
]);

/** Applies one model across `roles.default` and every individual role so `/model` and `--model` govern everything. */
export function applyGlobalModel(rolesConfig: RolesConfig, model: ModelRef): RolesConfig {
	const nextRoles = { ...rolesConfig.roles };
	for (const role of ROLES) {
		nextRoles[role] = { ...nextRoles[role], model, pinned: true };
	}
	return { ...rolesConfig, default: model, roles: nextRoles };
}

/** Change the shell policy as a unit. Local mode has no network boundary. */
export function setSandbox(config: BedrockConfig, enabled: boolean): void {
	config.permissions = enabled ? (config.permissions === "strict" ? "strict" : "standard") : "yolo";
	config.network = enabled ? "none" : "all";
}

/** Loads and merges the user and project config. Never throws on a missing file. */
export function loadConfig(cwd: string, options: { ignoreSavedModel?: boolean } = {}): LoadedConfig {
	const config = defaultConfig();
	const sources: string[] = ["defaults"];
	const warnings: string[] = [];
	const preference = options.ignoreSavedModel ? undefined : savedModel();
	const paths = [join(dirname(defaultAuthPath()), "config.yml"), join(cwd, ".bedrock", "config.yml")];
	for (const [index, path] of paths.entries()) {
		if (index === 1) {
			if (preference) config.roles = applyGlobalModel(config.roles, preference);
			const effort = viewSettings().effort;
			if (isEffort(effort)) config.roles.roles.worker = { ...config.roles.roles.worker, effort };
		}
		const loaded = readYaml(path);
		if (!loaded) continue;
		if (loaded.error) {
			warnings.push(loaded.error);
			setSandbox(config, true);
			continue;
		}
		sources.push(path);
		const value = loaded.value;
		for (const key of Object.keys(value)) {
			if (!KNOWN_KEYS.has(key)) warnings.push(`${path}: unknown config key "${key}" (ignored)`);
		}
		if (value.roles && typeof value.roles === "object") {
			const roles = value.roles as Partial<RolesConfig> & { default?: string };
			if (roles.default) config.roles.default = roles.default;
			if (roles.roles && typeof roles.roles === "object") {
				config.roles.roles = { ...config.roles.roles, ...(roles.roles as RolesConfig["roles"]) };
			}
		}
		if (value.loop && typeof value.loop === "object")
			config.loop = { ...config.loop, ...(value.loop as Partial<LoopConfig>) };
		if (value.budget && typeof value.budget === "object")
			config.budget = { ...config.budget, ...(value.budget as BudgetLimits) };
		if (value.edits && typeof value.edits === "object")
			config.edits = { ...config.edits, ...(value.edits as BedrockConfig["edits"]) };
		if (value.memory && typeof value.memory === "object")
			config.memory = { ...config.memory, ...(value.memory as BedrockConfig["memory"]) };
		const wasProtected = config.permissions !== "yolo";
		const invalidPermissions =
			value.permissions !== undefined &&
			(typeof value.permissions !== "string" || !["yolo", "standard", "strict"].includes(value.permissions));
		const invalidSandbox = value.sandbox !== undefined && typeof value.sandbox !== "boolean";
		if (invalidPermissions || invalidSandbox) {
			warnings.push(`${path}: invalid permissions or sandbox setting, using protected mode`);
			setSandbox(config, true);
		} else if (index === 1 && wasProtected && (value.permissions === "yolo" || value.sandbox === false)) {
			warnings.push(`${path}: use /sandbox off to override a protected user configuration`);
		} else if (value.sandbox === false || (value.permissions === "yolo" && value.sandbox !== true)) {
			setSandbox(config, false);
		} else {
			if (value.permissions === "standard" || value.permissions === "strict") {
				if (!wasProtected) config.network = "none";
				config.permissions = value.permissions;
			}
			if (
				value.sandbox === true ||
				(!wasProtected && (value.network === "none" || value.isolation === "container"))
			) {
				setSandbox(config, true);
			}
		}
		if (typeof value.isolation === "string" && ["worktree", "copy", "container"].includes(value.isolation)) {
			config.isolation = value.isolation as BedrockConfig["isolation"];
		}
		if (typeof value.containerImage === "string") config.containerImage = value.containerImage;
		if (config.permissions !== "yolo" && (value.network === "none" || value.network === "all"))
			config.network = value.network;
		if (value.web === "off" || value.web === "search" || value.web === "full") config.web = value.web;
		if (typeof value.stateDir === "string") config.stateDir = value.stateDir;
	}
	const accessPath = sandboxPreferencePath(cwd);
	try {
		const enabled = savedSandbox(accessPath);
		if (enabled !== undefined) {
			setSandbox(config, enabled);
			sources.push(accessPath);
		}
	} catch (error) {
		warnings.push(`${(error as Error).message}, using protected mode`);
		setSandbox(config, true);
	}
	config.stateDir = resolve(cwd, config.stateDir);
	return { config, sources, warnings };
}

/** Applies command-line overrides that map directly onto config keys. */
export function applyOverrides(
	config: BedrockConfig,
	overrides: {
		model?: string;
		role?: Role;
		maxUsd?: number;
		permissions?: string;
		sandbox?: boolean;
		isolation?: string;
		parallel?: number;
		network?: string;
	},
): BedrockConfig {
	const next: BedrockConfig = {
		...config,
		roles: { ...config.roles, roles: { ...config.roles.roles } },
		loop: { ...config.loop },
		budget: { ...config.budget },
	};
	if (overrides.model) {
		if (overrides.role)
			next.roles.roles[overrides.role] = {
				...next.roles.roles[overrides.role],
				model: overrides.model,
				pinned: true,
			};
		else next.roles = applyGlobalModel(next.roles, overrides.model);
	}
	if (overrides.maxUsd !== undefined) next.budget = { ...next.budget, usd: overrides.maxUsd };
	if (overrides.parallel !== undefined) {
		next.loop = { ...next.loop, maxParallelWorkers: overrides.parallel };
		next.budget = { ...next.budget, maxParallelWorkers: overrides.parallel };
	}
	const { permissions, sandbox, network } = overrides;
	if (permissions !== undefined && !["yolo", "standard", "strict"].includes(permissions))
		throw new Error("--permissions expects yolo, standard or strict");
	if (network !== undefined && network !== "none" && network !== "all")
		throw new Error("--network expects none or all");
	if (overrides.isolation !== undefined && !["worktree", "copy", "container"].includes(overrides.isolation))
		throw new Error("--isolation expects worktree, copy or container");
	const local = sandbox === false || permissions === "yolo";
	const protectedMode =
		sandbox === true ||
		permissions === "strict" ||
		permissions === "standard" ||
		network === "none" ||
		overrides.isolation === "container";
	if (local && protectedMode) throw new Error("Conflicting access options. Choose local access or --sandbox.");
	if (local) setSandbox(next, false);
	else if (sandbox === true || (protectedMode && next.permissions === "yolo")) setSandbox(next, true);
	if (permissions === "strict" || permissions === "standard") next.permissions = permissions;
	if (network) next.network = network;
	if (overrides.isolation) next.isolation = overrides.isolation as BedrockConfig["isolation"];
	return next;
}
