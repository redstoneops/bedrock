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

/** In-place missions retain fingerprints, never a second copy of project files. */
export type FileSnapshot = Map<string, { digest: string; lines?: string[] }>;

function lineKeys(data: Buffer, budget: number): string[] | undefined {
	if (!data.length) return [];
	if (data.includes(0) || !budget) return;
	const text = data.toString("latin1");
	const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	if (lines.length > Math.min(budget, 1500)) return;
	return lines.map((line) => createHash("sha256").update(line, "latin1").digest("hex"));
}

// Framed metadata and bounded reads avoid concatenation ambiguity and loading
// the entire workspace into memory. Links identify their targets, never follow them.
function fingerprint(root: string, base: string, files: string[], snapshot?: FileSnapshot): string {
	const hash = createHash("sha256").update(JSON.stringify(["bedrock-tree-v2", base]));
	const chunk = Buffer.allocUnsafe(64 * 1024);
	let lineBudget = 100_000;
	for (const file of files) {
		const path = join(root, file);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		const digest = snapshot ? createHash("sha256") : undefined;
		let lines: string[] | undefined;
		const feed = (bytes: string | Buffer) => {
			hash.update(bytes);
			digest?.update(bytes);
		};
		if (!stat) {
			feed(JSON.stringify([file, "deleted"]));
		} else if (stat.isSymbolicLink()) {
			feed(JSON.stringify([file, "link", readlinkSync(path, { encoding: "buffer" }).toString("hex")]));
		} else if (stat.isFile()) {
			feed(JSON.stringify([file, "file", stat.mode & 0o777, stat.size]));
			const small = snapshot && lineBudget > 0 && stat.size <= chunk.length ? Buffer.alloc(stat.size) : undefined;
			const fd = openSync(path, "r");
			try {
				let total = 0;
				for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
					const bytes = chunk.subarray(0, read);
					feed(bytes);
					if (small) bytes.copy(small, total);
					total += read;
				}
				if (total !== stat.size) throw new Error("file changed while computing its digest");
				if (small) {
					lines = lineKeys(small, lineBudget);
					lineBudget -= lines?.length ?? 0;
				}
			} finally {
				closeSync(fd);
			}
		} else throw new Error("unsupported entry in candidate tree");
		if (digest) snapshot?.set(file, { digest: digest.digest("hex"), lines });
	}
	// Preserve the 40-hex-character tree identifier used by existing proof readers.
	return hash.digest("hex").slice(0, 40);
}

/** Content identity without Git, independent of the absolute workspace path. */
export function hashTree(root: string, snapshot?: FileSnapshot): string {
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
	return fingerprint(root, "nogit", files.sort(), snapshot);
}

/** An empty identity is an I/O failure and can never support a passing result. */
export function treeHash(workspace: string, snapshot?: FileSnapshot): string {
	snapshot?.clear();
	try {
		const { base, files } = inspectChanges(workspace);
		if (base === undefined) return `nogit_${hashTree(workspace, snapshot)}`;
		if (snapshot && base) {
			// In-place runs need a before/after file inventory, including tracked
			// paths which are clean at just one end. Keep the gate hash unchanged.
			const tracked = gitOutput(workspace, ["ls-files", "-z", "--cached", "--", "."]).split("\0");
			const paths = [...new Set([...tracked, ...files])].filter((path) => {
				if (!path || excluded(path)) return false;
				const stat = lstatSync(join(workspace, path), { throwIfNoEntry: false });
				return stat?.isFile() || stat?.isSymbolicLink();
			});
			fingerprint(workspace, base, paths, snapshot);
		}
		return fingerprint(workspace, base, files, base ? undefined : snapshot);
	} catch {
		snapshot?.clear();
		return "";
	}
}
