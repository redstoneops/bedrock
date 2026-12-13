import { execFileSync, type SpawnSyncOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliverMission, prepareDeliveryBranch, snapshotCommit } from "../src/index.ts";

const remote = vi.hoisted(() => ({ calls: [] as string[][], refuseMerge: false }));
vi.mock("node:child_process", async (original) => {
	const cp = await original<typeof import("node:child_process")>();
	return {
		...cp,
		spawnSync(command: string, args: string[], options: SpawnSyncOptions) {
			if (command !== "gh" && !(command === "git" && args.includes("push")))
				return cp.spawnSync(command, args, options);
			remote.calls.push([command, ...args]);
			const output =
				args[0] === "repo"
					? JSON.stringify({ defaultBranchRef: { name: "main" }, squashMergeAllowed: true })
					: args[1] === "create"
						? "https://github.com/example/project/pull/7\n"
						: "";
			return { status: args[1] === "merge" && remote.refuseMerge ? 1 : 0, stdout: Buffer.from(output) };
		},
	};
});

const dirs: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixture(branch = "main") {
	const repo = mkdtempSync(join(tmpdir(), "bedrock-delivery-test-"));
	dirs.push(repo);
	git(repo, "init", "-q", "-b", branch);
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "user.name", "test");
	writeFileSync(join(repo, "task"), "initial\n");
	writeFileSync(join(repo, "other"), "original\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "init");
	return repo;
}

afterEach(() => {
	remote.calls.length = 0;
	remote.refuseMerge = false;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ready(repo: string) {
	const baseCommit = snapshotCommit(repo);
	const branch = prepareDeliveryBranch(repo, "mis_1");
	writeFileSync(join(repo, "task"), "done\n");
	const winnerCommit = snapshotCommit(repo);
	return { repo, branch, baseCommit, winnerCommit, goal: "private mission context" };
}

describe("delivery branch", () => {
	it.each(["main", "master", "trunk"])("leaves %s at the starting commit", (name) => {
		const repo = fixture(name);
		if (name === "trunk") {
			git(repo, "update-ref", "refs/remotes/origin/trunk", "HEAD");
			git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
		}
		const branch = prepareDeliveryBranch(repo, "mis_1");
		expect(branch).toMatchObject({ branch: "bedrock/mis_1", base: name, created: true });
		expect(git(repo, "rev-parse", name)).toBe(branch.head);
		expect(git(repo, "branch", "--show-current")).toBe(branch.branch);
	});

	it("keeps the active feature branch and refuses conflicting branch names", () => {
		const repo = fixture("fix/bug");
		expect(prepareDeliveryBranch(repo, "mis_1")).toMatchObject({ branch: "fix/bug", created: false });
		git(repo, "switch", "-qc", "main");
		expect(() => prepareDeliveryBranch(repo, "mis_1", "master")).toThrow();
		expect(() => prepareDeliveryBranch(repo, "mis_1", "fix/bug")).toThrow();
		expect(git(repo, "branch", "--show-current")).toBe("main");
	});
});

describe("opt-in delivery", () => {
	it("commits only the mission delta and leaves unrelated staged, unstaged and untracked work intact", () => {
		const repo = fixture();
		writeFileSync(join(repo, "other"), "staged\n");
		git(repo, "add", "other");
		writeFileSync(join(repo, "other"), "unstaged\n");
		writeFileSync(join(repo, "notes"), "draft\n");
		const baseCommit = snapshotCommit(repo);
		const branch = prepareDeliveryBranch(repo, "mis_2");
		rmSync(join(repo, "task"));
		const path = ":(glob) weird\nname";
		writeFileSync(join(repo, path), Buffer.from([0, 255, 1]));
		const winnerCommit = snapshotCommit(repo);
		const result = deliverMission({ repo, branch, baseCommit, winnerCommit });
		expect(result).toMatchObject({ ok: true, commit: git(repo, "rev-parse", "HEAD") });
		expect(result.detail).toContain("only the full workspace was verified");
		expect(git(repo, "rev-parse", "main")).toBe(branch.head);
		expect(git(repo, "show", "HEAD:other")).toBe("original");
		expect(git(repo, "show", ":other")).toBe("staged");
		expect(readFileSync(join(repo, "other"), "utf8")).toBe("unstaged\n");
		expect(git(repo, "diff", "--cached", "--name-only")).toBe("other");
		expect(git(repo, "ls-files", "--others", "--exclude-standard")).toBe("notes");
		expect(git(repo, "ls-tree", "--name-only", "HEAD", "--", "task")).toBe("");
		expect(execFileSync("git", ["show", `HEAD:${path}`], { cwd: repo })).toEqual(Buffer.from([0, 255, 1]));
		expect(remote.calls).toEqual([]);
	});

	it.each([false, true])("withholds a PR that depends on an uncommitted file (auto-merge %s)", (autoMerge) => {
		const repo = fixture();
		git(repo, "remote", "add", "origin", "https://github.com/example/project.git");
		writeFileSync(join(repo, "local.cjs"), "module.exports = 42;");
		const baseCommit = snapshotCommit(repo);
		const branch = prepareDeliveryBranch(repo, "mis_3");
		writeFileSync(join(repo, "task"), "require('node:assert').strictEqual(require('./local.cjs'), 42);");
		const winnerCommit = snapshotCommit(repo);
		execFileSync(process.execPath, ["task"], { cwd: repo });
		const result = deliverMission({ repo, branch, baseCommit, winnerCommit, pullRequest: true, autoMerge });
		expect(result.ok).toBe(false);
		expect(result.detail).toContain("publication blocked");
		expect(result.commit).toBe(git(repo, "rev-parse", "HEAD"));
		expect(git(repo, "ls-tree", "--name-only", "HEAD", "--", "local.cjs")).toBe("");
		expect(git(repo, "ls-files", "--others", "--exclude-standard")).toBe("local.cjs");
		expect(remote.calls).toEqual([]);
	});

	it("leaves overlapping work and changed checkouts for review", () => {
		const repo = fixture();
		writeFileSync(join(repo, "task"), "user draft\n");
		const options = ready(repo);
		expect(deliverMission(options)).toMatchObject({ ok: false, detail: expect.stringContaining("prior edits") });
		writeFileSync(join(repo, "other"), "changed while running\n");
		expect(deliverMission(options)).toMatchObject({ ok: false, detail: expect.stringContaining("checkout differs") });
		expect(git(repo, "rev-parse", "HEAD")).toBe(options.branch.head);
	});

	it("rejects branch drift and implicit publication", () => {
		const repo = fixture();
		const options = ready(repo);
		expect(deliverMission({ ...options, autoMerge: true })).toMatchObject({ ok: false });
		git(repo, "switch", "-q", "main");
		expect(deliverMission(options)).toMatchObject({ ok: false });
		expect(git(repo, "rev-parse", "HEAD")).toBe(options.branch.head);
		expect(remote.calls).toEqual([]);
	});

	it.each(["pr", "merge", "denied"])("uses only the requested publication steps (%s)", (mode) => {
		const repo = fixture();
		git(repo, "remote", "add", "origin", "https://github.com/example/project.git");
		const options = ready(repo);
		remote.refuseMerge = mode === "denied";
		const result = deliverMission({ ...options, pullRequest: true, autoMerge: mode !== "pr" });
		const commit = git(repo, "rev-parse", "HEAD");
		expect(result).toMatchObject({
			ok: mode !== "denied",
			commit,
			prUrl: "https://github.com/example/project/pull/7",
		});
		expect(remote.calls[1]).toEqual(["git", "push", "origin", `${commit}:refs/heads/bedrock/mis_1`]);
		expect(remote.calls[2]).toContain("--head");
		expect(remote.calls[2]).toContain("example/project");
		expect(JSON.stringify(remote.calls)).not.toContain(options.goal);
		expect(git(repo, "log", "-1", "--pretty=%B")).not.toContain(options.goal);
		if (mode === "pr") expect(remote.calls).toHaveLength(3);
		else {
			expect(remote.calls[3]).toEqual([
				"gh",
				"pr",
				"merge",
				result.prUrl,
				"--auto",
				"--squash",
				"--match-head-commit",
				commit,
			]);
			expect(Boolean(result.autoMerge)).toBe(mode === "merge");
		}
	});
});
