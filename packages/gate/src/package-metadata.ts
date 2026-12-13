// Metadata used for discovery only. The gate separately pins the source
// scripts and entrypoints it depends on before any worker can modify them.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PackageMetadata =
	| { status: "missing" | "invalid" }
	| { status: "ready"; scripts: Record<string, string>; workspaces: boolean; packageManager?: string };

const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A project under repair may have an incomplete package.json. Only discover actual scripts. */
export function readPackageMetadata(workspace: string): PackageMetadata {
	const path = join(workspace, "package.json");
	try {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (!entry) return { status: "missing" };
		if (!entry.isFile()) return { status: "invalid" };
		const pkg: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!object(pkg)) return { status: "invalid" };
		const scripts = object(pkg.scripts)
			? Object.fromEntries(
					Object.entries(pkg.scripts).filter(
						(pair): pair is [string, string] => typeof pair[1] === "string" && Boolean(pair[1].trim()),
					),
				)
			: {};
		return {
			status: "ready",
			scripts,
			workspaces: Array.isArray(pkg.workspaces) || object(pkg.workspaces),
			packageManager: typeof pkg.packageManager === "string" ? pkg.packageManager.trim() || undefined : undefined,
		};
	} catch {
		return { status: "invalid" };
	}
}
