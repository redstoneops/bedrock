// Bind package-manager checks to the scripts they resolve to before a worker starts.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandCheck, IntegrityRules } from "@bedrock/protocol";

type Inputs = NonNullable<IntegrityRules["scriptInputs"]>;

function manifest(root: string): Record<string, unknown> {
	const path = join(root, "package.json");
	if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error("missing package.json");
	return JSON.parse(readFileSync(path, "utf8")).scripts ?? {};
}

function digest(root: string, scripts: Record<string, unknown>, names: string[], files: string[]): string {
	const hash = createHash("sha256");
	hash.update(JSON.stringify(names.map((name) => [name, scripts[name] ?? null])));
	for (const file of files) {
		const path = join(root, file);
		if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error("missing test entrypoint");
		hash.update(JSON.stringify([file, createHash("sha256").update(readFileSync(path)).digest("hex")]));
	}
	return hash.digest("hex");
}

/** Track only commands used by the gate, their lifecycle hooks and simple Node test entrypoints. */
export function pinScripts(root: string, checks: CommandCheck[]): Inputs | undefined {
	const names = new Set<string>();
	for (const { command, cwd } of checks) {
		if (cwd) continue;
		const name = /^(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)(?:\s|$)/.exec(command.trim())?.[1];
		if (name) for (const prefix of ["pre", "", "post"]) names.add(prefix + name);
	}
	if (!names.size || !lstatSync(join(root, "package.json"), { throwIfNoEntry: false })) return;
	const scripts = manifest(root);
	const files: string[] = [];
	if (names.has("test") && typeof scripts.test === "string") {
		const file = /^node\s+(?:\.\/)?([\w.-]+(?:\/[\w.-]+)*\.[cm]?[jt]s)(?:\s|$)/.exec(scripts.test)?.[1];
		if (file && !file.split("/").includes("..") && lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile())
			files.push(file);
	}
	return { names: [...names], files, digest: digest(root, scripts, [...names], files) };
}

export function scriptsMatch(root: string, inputs?: Inputs): boolean {
	if (!inputs) return true;
	try {
		return digest(root, manifest(root), inputs.names, inputs.files) === inputs.digest;
	} catch {
		return false;
	}
}
