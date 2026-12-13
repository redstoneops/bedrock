import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { scout } from "../src/index.ts";

let workspace: string;
beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "bedrock-scout-"));
});
afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});
const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
const inspect = () => scout({ workspace, probes: "none" });

it("keeps a plain folder and a Git checkout with no initial commit distinct from a committed revision", () => {
	expect(inspect().vcs).toBeUndefined();
	git("init", "-q");
	const report = inspect();
	expect(report.vcs).toBeUndefined();
	expect(report.notes.join(" ")).not.toContain("HEAD:");
});

it("reads branch, detached revision and dirty state without treating filenames as headers", () => {
	git("init", "-q", "-b", "topic/área");
	writeFileSync(join(workspace, "README.md"), "a\n");
	git("add", "README.md");
	git(
		"-c",
		"user.name=Field fixture",
		"-c",
		"user.email=scout@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"test subject",
	);
	const commit = git("rev-parse", "HEAD");
	const clean = inspect();
	expect(clean.vcs).toEqual({ kind: "git", branch: "topic/área", commit, clean: true });
	expect(clean.notes).toContain("HEAD: test subject");
	git("checkout", "-q", "--detach");
	expect(inspect().vcs).toMatchObject({ branch: "HEAD", commit, clean: true });
	const name = "text\n# branch.head fabricated";
	writeFileSync(join(workspace, name), "input");
	expect(inspect().vcs).toMatchObject({ branch: "HEAD", commit, clean: false });
	git("add", "--", name);
	expect(inspect().vcs?.clean).toBe(false);
});
