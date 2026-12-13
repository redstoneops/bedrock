import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyCandidate,
	commitAll,
	createWorktree,
	diffBetween,
	diffStatBetween,
	linkDependencyDirs,
	removeWorktree,
	snapshotCommit,
	workspaceMatchesCommit,
} from "../src/index.ts";

const dirs: string[] = [];
function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-snap-"));
	dirs.push(dir);
	writeFileSync(join(dir, "a.txt"), "one\n");
	writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("snapshots and candidates", () => {
	it("accepts an empty Git tree containing only new runtime files", () => {
		const dir = mkdtempSync(join(tmpdir(), "bedrock-empty-"));
		dirs.push(dir);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
		git("init", "-q");
		git("-c", "user.email=t@e.com", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init");
		mkdirSync(join(dir, ".bedrock"));
		writeFileSync(join(dir, ".bedrock", "progress"), "starting");
		const base = snapshotCommit(dir);
		expect(git("ls-tree", "-r", base)).toBe("");
		expect(workspaceMatchesCommit(dir, base)).toBe(true);
	});
	it("checks the full checkout against a snapshot while preserving staged edits and HEAD", () => {
		const dir = repo();
		const path = join(dir, "a.txt");
		const odd = join(dir, " space\tand\nnewline ");
		writeFileSync(path, "staged\n");
		execFileSync("git", ["add", "a.txt"], { cwd: dir });
		writeFileSync(path, "working\n");
		writeFileSync(odd, Buffer.from([0, 255, 1]));
		const snapshot = snapshotCommit(dir);
		const index = readFileSync(join(dir, ".git", "index"));
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir });
		mkdirSync(join(dir, ".bedrock"));
		writeFileSync(join(dir, ".bedrock", "progress"), "still running");
		mkdirSync(join(dir, "node_modules"));
		writeFileSync(join(dir, "node_modules", "ignored"), "generated");
		expect(workspaceMatchesCommit(dir, snapshot)).toBe(true);
		writeFileSync(join(dir, ".git", "info", "exclude"), "/.bedrock/\n");
		expect(workspaceMatchesCommit(dir, snapshot)).toBe(true);
		expect(workspaceMatchesCommit(dir, "HEAD")).toBe(false);
		writeFileSync(join(dir, "elsewhere.txt"), "unrelated change");
		expect(workspaceMatchesCommit(dir, snapshot)).toBe(false);
		rmSync(join(dir, "elsewhere.txt"));
		writeFileSync(odd, Buffer.from([0, 255, 2]));
		expect(workspaceMatchesCommit(dir, snapshot)).toBe(false);
		rmSync(odd);
		expect(workspaceMatchesCommit(dir, snapshot)).toBe(false);
		expect(readFileSync(join(dir, ".git", "index"))).toEqual(index);
		expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir })).toEqual(head);
	});

	it.skipIf(process.platform === "win32")("distinguishes executable modes and symlink targets", () => {
		const dir = repo();
		const file = join(dir, "a.txt");
		const link = join(dir, "link");
		symlinkSync("a.txt", link);
		const base = snapshotCommit(dir);
		expect(workspaceMatchesCommit(dir, base)).toBe(true);
		chmodSync(file, 0o755);
		expect(workspaceMatchesCommit(dir, base)).toBe(false);
		chmodSync(file, 0o644);
		expect(workspaceMatchesCommit(dir, base)).toBe(true);
		rmSync(link);
		symlinkSync("./a.txt", link);
		expect(workspaceMatchesCommit(dir, base)).toBe(false);
	});

	it("refuses an unavailable or invalid commit and a missing workspace", () => {
		const dir = repo();
		expect(workspaceMatchesCommit(dir, "missing-revision")).toBe(false);
		expect(workspaceMatchesCommit(dir, "")).toBe(false);
		expect(workspaceMatchesCommit(dir, "HEAD^{tree}")).toBe(false);
		expect(workspaceMatchesCommit(join(dir, "missing"), "HEAD")).toBe(false);
	});

	it("returns HEAD for a clean tree and a new commit for a dirty one, without touching the index", () => {
		const dir = repo();
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
		expect(snapshotCommit(dir)).toBe(head);
		writeFileSync(join(dir, "a.txt"), "dirty\n");
		writeFileSync(join(dir, "new.txt"), "untracked\n");
		mkdirSync(join(dir, ".bedrock"));
		writeFileSync(join(dir, ".bedrock", "state.json"), "{}");
		const snap = snapshotCommit(dir);
		expect(snap).not.toBe(head);
		const files = execFileSync("git", ["ls-tree", "--name-only", snap], { cwd: dir, encoding: "utf8" });
		expect(files).toContain("new.txt");
		expect(files).not.toContain(".bedrock");
		expect(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: dir, encoding: "utf8" }).trim()).toBe("");
		expect(execFileSync("git", ["show", `${snap}:a.txt`], { cwd: dir, encoding: "utf8" })).toBe("dirty\n");
	});

	it("keeps versioned .bedrock guidance on clean and dirty branches without capturing runtime state", () => {
		const dir = repo();
		const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
		const context = join(dir, ".bedrock", "CONTEXT.md");
		const skill = join(dir, ".bedrock", "skills", "test");
		mkdirSync(skill, { recursive: true });
		writeFileSync(context, "shared");
		writeFileSync(join(skill, "SKILL.md"), "guide");
		git("add", ".bedrock");
		git("commit", "-qm", "project guidance");
		const clean = snapshotCommit(dir);
		expect(workspaceMatchesCommit(dir, clean)).toBe(true);
		writeFileSync(context, "staged");
		git("add", ".bedrock/CONTEXT.md");
		writeFileSync(context, "working");
		writeFileSync(join(dir, ".bedrock", "state.json"), "{}");
		writeFileSync(join(dir, ".git", "info", "exclude"), "/.bedrock/\n");
		const dirty = snapshotCommit(dir);
		expect(git("show", `${dirty}:.bedrock/CONTEXT.md`)).toBe("working");
		expect(git("show", `${dirty}:.bedrock/skills/test/SKILL.md`)).toBe("guide");
		expect(git("show", ":.bedrock/CONTEXT.md")).toBe("staged");
		expect(git("ls-tree", "-r", "--name-only", dirty)).not.toContain("state.json");
		expect(workspaceMatchesCommit(dir, dirty)).toBe(true);
		expect(workspaceMatchesCommit(dir, clean)).toBe(false);
		rmSync(context);
		expect(workspaceMatchesCommit(dir, dirty)).toBe(false);
	});

	it("omits new runtime state from candidate commits", () => {
		const dir = repo();
		mkdirSync(join(dir, ".bedrock"));
		writeFileSync(join(dir, ".bedrock", "state.json"), "{}");
		execFileSync("git", ["add", ".bedrock/state.json"], { cwd: dir });
		writeFileSync(join(dir, ".bedrock", "progress.log"), "running");
		writeFileSync(join(dir, "a.txt"), "fixed");
		const commit = commitAll(dir, "candidate");
		const files = execFileSync("git", ["ls-tree", "-r", "--name-only", commit], { cwd: dir, encoding: "utf8" });
		expect(files).not.toContain(".bedrock");
		expect(workspaceMatchesCommit(dir, commit)).toBe(true);
	});

	it("links dependency dirs, commits a candidate without them, and applies it back", () => {
		const dir = repo();
		mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
		const nested = ["apps", "libs", "packages"].map((parent) => join(parent, "my project"));
		for (const path of nested) {
			mkdirSync(join(dir, path, "node_modules"), { recursive: true });
			writeFileSync(join(dir, path, "index.js"), "export {};\n");
		}
		writeFileSync(join(dir, "a.txt"), "dirty base\n");
		const base = snapshotCommit(dir);
		const worktree = createWorktree({
			repo: dir,
			root: join(tmpdir(), `bedrock-wt-${Date.now()}`),
			label: "w1",
			base,
		});
		dirs.push(join(worktree.path, ".."));
		expect(linkDependencyDirs(dir, worktree.path).sort()).toEqual(
			["node_modules", ...nested.map((path) => join(path, "node_modules"))].sort(),
		);
		expect(lstatSync(join(worktree.path, "node_modules")).isSymbolicLink()).toBe(true);
		expect(commitAll(worktree.path, "no project edits")).toBe(base);
		writeFileSync(join(worktree.path, "a.txt"), "fixed\n");
		const commit = commitAll(worktree.path, "candidate");
		expect(
			execFileSync("git", ["ls-tree", "-r", "--name-only", commit], { cwd: dir, encoding: "utf8" }),
		).not.toContain("node_modules");
		expect(diffStatBetween(dir, base, commit)).toEqual({ files: 1, additions: 1, deletions: 1 });
		expect(workspaceMatchesCommit(dir, base)).toBe(true);
		expect(workspaceMatchesCommit(dir, commit)).toBe(false);
		const applied = applyCandidate(dir, base, commit);
		expect(applied.ok).toBe(true);
		expect(workspaceMatchesCommit(dir, commit)).toBe(true);
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("fixed\n");
		removeWorktree(worktree, true);
		expect(existsSync(worktree.path)).toBe(false);
	});

	it("reports staging and diff failures instead of using stale commits or empty patches", () => {
		const dir = repo();
		const base = snapshotCommit(dir);
		writeFileSync(join(dir, ".git", "index.lock"), "");
		writeFileSync(join(dir, "a.txt"), "changed\n");
		expect(() => commitAll(dir, "locked")).toThrow(/add failed/);
		expect(() => diffBetween(dir, base, "missing-revision")).toThrow(/diff failed/);
		expect(() => diffStatBetween(dir, base, "missing-revision")).toThrow(/diff failed/);
		expect(applyCandidate(dir, base, "missing-revision")).toMatchObject({ ok: false, files: [] });
		expect(diffBetween(dir, base, base)).toBe("");
	});

	it("preserves binary patches, non-UTF8 text, trailing spaces and filenames through apply", () => {
		const dir = repo();
		const base = snapshotCommit(dir);
		const worktree = createWorktree({
			repo: dir,
			root: mkdtempSync(join(tmpdir(), "bedrock-binary-")),
			label: "patch",
			base,
		});
		dirs.push(join(worktree.path, ".."));
		const files = new Map([
			[" foo\nbar ", Buffer.from([0xff, 0x61, 0x0a])],
			["patch.bin", Buffer.from([0, 255, 1, 128])],
			["spaces.txt", Buffer.from("text   \n\n")],
		]);
		for (const [path, bytes] of files) writeFileSync(join(worktree.path, path), bytes);
		const commit = commitAll(worktree.path, "add files");
		expect(diffBetween(dir, base, commit)).toBe(
			execFileSync("git", ["diff", "--binary", base, commit], { cwd: dir, encoding: "utf8" }),
		);
		const result = applyCandidate(dir, base, commit);
		expect(result.ok).toBe(true);
		expect(result.files.sort()).toEqual([...files.keys()].sort());
		for (const [path, bytes] of files) expect(readFileSync(join(dir, path))).toEqual(bytes);
		expect(workspaceMatchesCommit(dir, commit)).toBe(true);
		removeWorktree(worktree, true);
	});

	it("reports a conflict instead of clobbering a user edit", () => {
		const dir = repo();
		const base = snapshotCommit(dir);
		const worktree = createWorktree({
			repo: dir,
			root: join(tmpdir(), `bedrock-wt-${Date.now()}-c`),
			label: "w2",
			base,
		});
		dirs.push(join(worktree.path, ".."));
		writeFileSync(join(worktree.path, "a.txt"), "worker\n");
		const commit = commitAll(worktree.path, "candidate");
		writeFileSync(join(dir, "a.txt"), "user edited meanwhile\n");
		const applied = applyCandidate(dir, base, commit);
		expect(applied.ok).toBe(false);
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toContain("user edited meanwhile");
		removeWorktree(worktree, true);
	});
});
