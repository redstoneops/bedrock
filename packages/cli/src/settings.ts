// Machine-written preferences, separate from hand-edited YAML config.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultAuthPath } from "@bedrock/ai";

function settingsPath(): string {
	return join(dirname(defaultAuthPath()), "settings.json");
}

export function savedModel(path = settingsPath()): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { model?: unknown } | null;
		return typeof parsed?.model === "string" && parsed.model.trim() ? parsed.model.trim() : undefined;
	} catch {
		return undefined;
	}
}

export function saveModel(model?: string, path = settingsPath()): void {
	writePreference(path, model ? { model } : {});
}

/** Keep a local trust decision out of the repository and its workers' snapshots. */
export function sandboxPreferencePath(workspace: string): string {
	const key = createHash("sha256")
		.update(existsSync(workspace) ? realpathSync(workspace) : resolve(workspace))
		.digest("hex");
	return join(dirname(defaultAuthPath()), "projects", `${key}.json`);
}

export function saveSandbox(workspace: string, sandbox: boolean): void {
	writePreference(sandboxPreferencePath(workspace), { sandbox });
}

export function savedSandbox(path: string): boolean | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { sandbox?: unknown } | null;
		if (typeof parsed?.sandbox === "boolean") return parsed.sandbox;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
	}
	// Never turn a broken preference into unprompted local access.
	throw new Error(`Cannot read sandbox preference at ${path}`);
}

/** Shared display choices live separately from model pins and per-workspace trust. */
export function viewSettings(path = join(dirname(settingsPath()), "ui.json")): Record<string, unknown> {
	try {
		const prefs = JSON.parse(readFileSync(path, "utf8"));
		return prefs && typeof prefs === "object" && !Array.isArray(prefs) ? prefs : {};
	} catch {
		return {};
	}
}

export function saveViewSettings(changes: Record<string, unknown>, path = join(dirname(settingsPath()), "ui.json")) {
	writePreference(path, { ...viewSettings(path), ...changes });
}

function writePreference(path: string, body: Record<string, unknown>): void {
	mkdirSync(dirname(path), { mode: 0o700, recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}
