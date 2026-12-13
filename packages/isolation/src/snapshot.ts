// @bedrock/isolation: snapshotting a dirty working tree and applying a winner back.
//
// Workers branch from a snapshot commit of the primary working tree, built with a
// temporary index, so uncommitted and untracked user changes are included and
// the user's own index and HEAD are never touched. When a candidate wins, its
// diff against the snapshot is applied to the primary working tree; nothing is
// committed on the user's behalf.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function git(cwd: string, args: string[], env: Record<string, string> = {}, input?: Buffer) {
	const result = spawnSync("git", args, {
		cwd,
		env: { ...process.env, ...env },
		input,
		maxBuffer: 256 * 1024 * 1024,
	});
	return {
		ok: result.status === 0 && !result.error,
		status: result.error ? null : result.status,
		bytes: result.stdout ?? Buffer.alloc(0),
		get stdout() {
			return this.bytes.toString().trim();
		},
		stderr: result.error?.message ?? result.stderr?.toString().trim() ?? "",
	};
}

/** The CLI writes runtime files alongside versioned context. Only refresh existing .bedrock entries. */
function stageProject(repo: string, env: Record<string, string> = {}) {
	const config = ["-c", "core.fileMode=true", "-c", "core.symlinks=true"];
	const add = git(
		repo,
		[...config, "add", "-A", "--", ":/", ":(top,exclude,glob)[.]bedrock", ":(top,exclude,glob)[.]bedrock/**"],
		env,
	);
	if (!add.ok) throw new Error(`add failed in ${repo}: ${add.stderr}`);
	if (!env.GIT_INDEX_FILE) {
		// A worker may already have staged a new runtime file. Restore just that directory in its index.
		const restore = git(repo, ["reset", "-q", "HEAD", "--", ":(top).bedrock"]);
		if (!restore.ok) throw new Error(`cannot exclude harness state: ${restore.stderr}`);
	}
	const tracked = git(repo, [...config, "add", "-u", "--", ":/"], env);
	if (!tracked.ok) throw new Error(`cannot update tracked files: ${tracked.stderr}`);
}

/** Rebuild the complete project tree without reading staged content or changing the user's index. */
function workspaceTree(repo: string, base: string): string {
	const scratch = mkdtempSync(join(tmpdir(), "bedrock-index-"));
	const env = { GIT_INDEX_FILE: join(scratch, "index") };
	try {
		const read = git(repo, ["read-tree", base], env);
		if (!read.ok) throw new Error(`read-tree failed: ${read.stderr}`);
		stageProject(repo, env);
		const tree = git(repo, ["write-tree"], env);
		if (!tree.ok) throw new Error(`write-tree failed: ${tree.stderr}`);
		return tree.stdout;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** Compare Git tree identities, including new paths. Failure to inspect either side cannot prove a match. */
export function workspaceMatchesCommit(repo: string, commit: string): boolean {
	if (!commit) return false;
	try {
		const tree = git(repo, ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}^{tree}`]);
		return tree.ok && tree.stdout.length > 0 && workspaceTree(repo, tree.stdout) === tree.stdout;
	} catch {
		return false;
	}
}

/**
 * Creates a commit holding the current working tree (tracked changes plus
 * untracked files that are not ignored), parented on HEAD. Returns HEAD itself
 * when the tree is clean.
 */
export function snapshotCommit(repo: string, message = "bedrock: snapshot of the working tree"): string {
	const head = git(repo, ["rev-parse", "HEAD"]);
	if (!head.ok) throw new Error(`cannot snapshot ${repo}: no HEAD commit (${head.stderr})`);
	const status = git(repo, ["--no-optional-locks", "status", "--porcelain"]);
	if (status.ok && status.stdout.length === 0) return head.stdout;
	const tree = workspaceTree(repo, head.stdout);
	const commit = git(repo, ["commit-tree", tree, "-p", head.stdout, "-m", message], {
		GIT_AUTHOR_NAME: "bedrock",
		GIT_AUTHOR_EMAIL: "bedrock@localhost",
		GIT_COMMITTER_NAME: "bedrock",
		GIT_COMMITTER_EMAIL: "bedrock@localhost",
	});
	if (!commit.ok) throw new Error(`commit-tree failed: ${commit.stderr}`);
	return commit.stdout;
}

/** Directories worth sharing into a worktree instead of reinstalling. */
const DEPENDENCY_DIRS = ["node_modules", ".venv", "venv"];

/**
 * Symlinks dependency directories (root and one level of packages) from the
 * primary checkout into a worktree, so `npm test` or `pytest` works there
 * without a reinstall. Build output directories are deliberately not shared:
 * two workers writing the same `target/` would race.
 */
export function linkDependencyDirs(primary: string, worktree: string): string[] {
	const linked: string[] = [];
	const candidates: string[] = [...DEPENDENCY_DIRS];
	for (const parent of ["packages", "apps", "libs"]) {
		const dir = join(primary, parent);
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir)) candidates.push(join(parent, name, "node_modules"));
	}
	for (const relative of candidates) {
		const source = join(primary, relative);
		const target = join(worktree, relative);
		if (!existsSync(source) || existsSync(target)) continue;
		if (!existsSync(join(target, ".."))) continue;
		try {
			if (!lstatSync(source).isDirectory()) continue;
			symlinkSync(source, target, "dir");
			linked.push(relative);
		} catch {
			// A failed link only costs a reinstall; never fail the worker for it.
		}
	}
	return linked;
}

/** Commit the worker project, excluding new harness state and shared dependency links. */
export function commitAll(worktree: string, message: string): string {
	stageProject(worktree);
	// A directory-only ignore rule does not cover a symlink to a shared dependency directory.
	const dependencies = DEPENDENCY_DIRS.flatMap((dir) => [`:(top,glob)**/${dir}`, `:(top,glob)**/${dir}/**`]);
	const reset = git(worktree, ["reset", "-q", "HEAD", "--", ...dependencies]);
	if (!reset.ok) throw new Error(`cannot unstage shared dependencies in ${worktree}: ${reset.stderr}`);
	const status = git(worktree, ["diff", "--cached", "--quiet"]);
	if (status.status === 1) {
		const committed = git(worktree, ["commit", "-q", "--no-verify", "-m", message], {
			GIT_AUTHOR_NAME: "bedrock",
			GIT_AUTHOR_EMAIL: "bedrock@localhost",
			GIT_COMMITTER_NAME: "bedrock",
			GIT_COMMITTER_EMAIL: "bedrock@localhost",
		});
		if (!committed.ok) throw new Error(`commit failed in ${worktree}: ${committed.stderr}`);
	} else if (!status.ok) throw new Error(`cannot inspect staged changes in ${worktree}: ${status.stderr}`);
	const head = git(worktree, ["rev-parse", "--verify", "HEAD^{commit}"]);
	if (!head.ok || !head.stdout) throw new Error(`cannot resolve candidate HEAD in ${worktree}: ${head.stderr}`);
	const clean = git(worktree, ["diff", "--quiet", head.stdout, "--"]);
	if (!clean.ok) throw new Error(`tracked files differ from candidate commit in ${worktree}: ${clean.stderr}`);
	return head.stdout;
}

/** Git's patch stream is byte-oriented. Even a text hunk may contain non-UTF8 bytes. */
function diffBytes(repo: string, from: string, to: string, ...format: string[]): Buffer {
	const diff = git(repo, [
		"diff",
		"--no-color",
		"--no-ext-diff",
		"--no-textconv",
		...format,
		"--end-of-options",
		from,
		to,
		"--",
	]);
	if (!diff.ok) throw new Error(`diff failed in ${repo}: ${diff.stderr}`);
	return diff.bytes;
}

/** Text view for review. Applying a patch always uses the original bytes. */
export function diffBetween(repo: string, from: string, to: string): string {
	return diffBytes(repo, from, to, "--binary").toString();
}

/** Additions, deletions and files changed between two commits. */
export function diffStatBetween(
	repo: string,
	from: string,
	to: string,
): { files: number; additions: number; deletions: number } {
	const numstat = diffBytes(repo, from, to, "--numstat").toString();
	let files = 0;
	let additions = 0;
	let deletions = 0;
	for (const line of numstat.split("\n")) {
		if (line.trim().length === 0) continue;
		const [added, removed] = line.split("\t");
		files += 1;
		additions += Number(added) || 0;
		deletions += Number(removed) || 0;
	}
	return { files, additions, deletions };
}

export interface ApplyResult {
	ok: boolean;
	detail: string;
	files: string[];
}

/**
 * Applies `from..to` to the primary working tree. Uses a three-way apply so a
 * user edit made during the mission conflicts loudly instead of being lost.
 */
export function applyCandidate(primary: string, from: string, to: string): ApplyResult {
	let diff: Buffer;
	let files: string[];
	try {
		diff = diffBytes(primary, from, to, "--binary", "--src-prefix=a/", "--dst-prefix=b/");
		if (diff.length === 0) return { ok: true, detail: "no changes to apply", files: [] };
		files = diffBytes(primary, from, to, "--name-only", "-z").toString().split("\0").filter(Boolean);
	} catch (error) {
		return { ok: false, detail: (error as Error).message, files: [] };
	}
	const check = git(primary, ["apply", "--check", "--whitespace=nowarn", "-"], {}, diff);
	if (!check.ok) {
		const threeWay = git(primary, ["apply", "--3way", "--whitespace=nowarn", "-"], {}, diff);
		return threeWay.ok
			? { ok: true, detail: "applied with a three-way merge", files }
			: { ok: false, detail: `the winning diff does not apply cleanly: ${check.stderr || threeWay.stderr}`, files };
	}
	const applied = git(primary, ["apply", "--whitespace=nowarn", "-"], {}, diff);
	return applied.ok ? { ok: true, detail: "applied", files } : { ok: false, detail: applied.stderr, files };
}
