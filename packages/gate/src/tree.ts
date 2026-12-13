// A clean checkout is represented by its commit. Hash only the paths that can
// differ from it, including new files that have no Git blob yet.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readlinkSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function hasGitMetadata(workspace: string): boolean {
	for (let path = resolve(workspace); ; path = dirname(path)) {
		if (existsSync(join(path, ".git"))) return true;
		if (dirname(path) === path) return false;
	}
}

function headCommit(workspace: string): string | undefined {
	const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: workspace, encoding: "utf8" });
	if (result.status === 0) return result.stdout.trim();
	if (result.status === 1) return ""; // Initialized repo without a first commit.
	if (!hasGitMetadata(workspace)) return undefined;
	throw new Error("could not read the Git revision");
}

export function gitOutput(workspace: string, args: string[]): string {
	const result = spawnSync("git", ["--literal-pathspecs", ...args], { cwd: workspace, maxBuffer: 64 * 1024 * 1024 });
	if (result.status !== 0 || result.error) throw new Error(`git ${args[0]} failed while inspecting the candidate`);
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
}

function excluded(file: string): boolean {
	if (file === ".bedrock" || file.startsWith(".bedrock/")) return !/^\.bedrock\/(gate|holdout)(\/|$)/.test(file);
	return file.split("/").some((name) => name === "node_modules" || name === ".venv" || name === "venv");
}

export interface Changes {
	base?: string;
	files: string[];
	untracked: Set<string>;
}

export function inspectChanges(workspace: string, baseCommit?: string): Changes {
	const base = baseCommit ?? headCommit(workspace);
	if (base === undefined) return { files: [], untracked: new Set() };
	const paths = (args: string[]) =>
		gitOutput(workspace, args)
			.split("\0")
			.filter((path) => path && !excluded(path));
	const untracked = new Set(paths(["ls-files", "-z", "--others", "--exclude-standard", "--", "."]));
	// Runtime state is usually ignored, but these two directories are protected inputs.
	if (existsSync(join(workspace, ".bedrock/gate")) || existsSync(join(workspace, ".bedrock/holdout"))) {
		for (const path of paths(["ls-files", "-z", "--others", "--", ".bedrock/gate", ".bedrock/holdout"]))
			untracked.add(path);
	}
	const tracked = base
		? paths(["diff", "--name-only", "--no-renames", "--relative", "-z", base, "--", "."])
		: paths(["ls-files", "--cached", "-z", "--", "."]);
	const files = [...new Set([...tracked, ...untracked])].sort();
	return { base, files, untracked };
}

/** Files changed since the base commit, relative to the workspace. */
export function changedFiles(workspace: string, baseCommit?: string): string[] {
	return inspectChanges(workspace, baseCommit).files;
}

// Framed metadata and bounded reads avoid concatenation ambiguity and loading
// the entire workspace into memory. Links identify their targets, never follow them.
function fingerprint(root: string, base: string, files: string[]): string {
	const hash = createHash("sha256").update(JSON.stringify(["bedrock-tree-v2", base]));
	const chunk = Buffer.allocUnsafe(64 * 1024);
	for (const file of files) {
		const path = join(root, file);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) {
			hash.update(JSON.stringify([file, "deleted"]));
		} else if (stat.isSymbolicLink()) {
			hash.update(JSON.stringify([file, "link", readlinkSync(path, { encoding: "buffer" }).toString("hex")]));
		} else if (stat.isFile()) {
			hash.update(JSON.stringify([file, "file", stat.mode & 0o777, stat.size]));
			const fd = openSync(path, "r");
			try {
				let total = 0;
				for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
					total += read;
					hash.update(chunk.subarray(0, read));
				}
				if (total !== stat.size) throw new Error("file changed while computing its digest");
			} finally {
				closeSync(fd);
			}
		} else throw new Error("unsupported entry in candidate tree");
	}
	// Preserve the 40-hex-character tree identifier used by existing proof readers.
	return hash.digest("hex").slice(0, 40);
}

/** Content identity without Git, independent of the absolute workspace path. */
export function hashTree(root: string): string {
	const files: string[] = [];
	const walk = (directory: string) => {
		for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
			const name = directory ? `${directory}/${entry.name}` : entry.name;
			if (entry.name === ".git" || (name !== ".bedrock" && excluded(name))) continue;
			if (entry.isDirectory()) walk(name);
			else files.push(name);
		}
	};
	walk("");
	return fingerprint(root, "nogit", files.sort());
}

/** An empty identity is an I/O failure and can never support a passing result. */
export function treeHash(workspace: string): string {
	try {
		const { base, files } = inspectChanges(workspace);
		return base === undefined ? `nogit_${hashTree(workspace)}` : fingerprint(workspace, base, files);
	} catch {
		return "";
	}
}
