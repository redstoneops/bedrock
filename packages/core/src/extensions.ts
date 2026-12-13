// Extensions are trusted host-side JavaScript, loaded only by explicit file path.
import { statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type BedrockEvent, type CommandCheck, createId } from "@bedrock/protocol";

export interface BedrockExtension {
	name: string;
	context?: string;
	checks?: Array<{ name: string; command: string; visibility?: "visible" | "holdout" }>;
	onEvent?(event: BedrockEvent): void;
}

export async function loadExtensions(paths: string[], workspace: string): Promise<BedrockExtension[]> {
	const loaded: BedrockExtension[] = [];
	for (const path of paths) {
		const absolute = resolve(workspace, path);
		if (![".mjs", ".js"].includes(extname(absolute)) || !statSync(absolute).isFile())
			throw new Error("expected an explicit .mjs or .js extension file");
		const module = await import(pathToFileURL(absolute).href);
		loaded.push(module.default);
	}
	validateExtensions(loaded);
	return loaded;
}

function validateExtensions(extensions: BedrockExtension[]) {
	const names = new Set<string>();
	for (const extension of extensions) {
		if (
			!extension ||
			typeof extension.name !== "string" ||
			!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(extension.name) ||
			names.has(extension.name)
		)
			throw new Error("expected a unique, lowercase extension name");
		names.add(extension.name);
		if (
			extension.context !== undefined &&
			(typeof extension.context !== "string" || extension.context.length > 12000)
		)
			throw new Error(`invalid context for ${extension.name}`);
		if (extension.onEvent !== undefined && typeof extension.onEvent !== "function")
			throw new Error(`invalid event hook for ${extension.name}`);
		if (extension.checks === undefined) continue;
		if (!Array.isArray(extension.checks)) throw new Error(`invalid checks for ${extension.name}`);
		const checks = new Set<string>();
		for (const check of extension.checks) {
			if (
				!check ||
				typeof check.name !== "string" ||
				!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(check.name) ||
				checks.has(check.name) ||
				typeof check.command !== "string" ||
				!check.command.trim() ||
				!["visible", "holdout"].includes(check.visibility ?? "visible")
			)
				throw new Error(`invalid or duplicate check for ${extension.name}`);
			checks.add(check.name);
		}
	}
}

/** Contributions are copied before the first event. Observers never receive live mission state. */
export function extensionHooks(extensions: BedrockExtension[]) {
	validateExtensions(extensions);
	const checks: CommandCheck[] = extensions.flatMap((extension) =>
		(extension.checks ?? []).map(
			(check): CommandCheck => ({
				id: createId("check"),
				name: `${extension.name}/${check.name}`,
				command: check.command,
				kind: "command",
				visibility: check.visibility ?? "visible",
				origin: check.visibility === "holdout" ? "holdout" : "acceptance",
				expect: { kind: "exit_code", code: 0 },
			}),
		),
	);
	const context = extensions
		.filter((e) => e.context)
		.map((e) => `## Extension: ${e.name}\n${e.context}`)
		.join("\n\n");
	const observers = new Map(extensions.filter((e) => e.onEvent).map((e) => [e.name, e.onEvent]));
	const warnings = new Set<string>();
	return {
		checks,
		context,
		warnings,
		emit(event: BedrockEvent) {
			for (const [name, observe] of observers) {
				const failed = () => {
					observers.delete(name);
					warnings.add(`extension ${name} stopped receiving events after a hook error`);
				};
				try {
					Promise.resolve(observe?.(structuredClone(event))).catch(failed);
				} catch {
					failed();
				}
			}
		},
	};
}
