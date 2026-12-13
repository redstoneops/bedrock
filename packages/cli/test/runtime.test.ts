import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { excludeStateDir } from "../src/runtime.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(separate = false) {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-exclude-"));
	dirs.push(dir);
	const repo = join(dir, "repo");
	const gitDir = separate ? join(dir, "common dir") : join(repo, ".git");
	mkdirSync(repo);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
	git("init", "-q", ...(separate ? ["--separate-git-dir", gitDir] : []));
	return { repo, git, exclude: join(gitDir, "info", "exclude") };
}

function state(workspace: string) {
	const path = join(workspace, ".bedrock");
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "ledger.sqlite"), "fixture");
	return path;
}

it("excludes only the selected nested workspace, even with Git pattern characters", () => {
	const { repo, git, exclude } = fixture();
	const folder = process.platform === "win32" ? "docs [a]" : "docs [a]*?";
	const workspace = join(repo, folder);
	const stateDir = state(workspace);
	state(repo);
	state(join(repo, "docs a"));
	state(join(repo, "docs [a]12"));
	writeFileSync(exclude, "# keep");
	excludeStateDir(workspace, stateDir);
	excludeStateDir(workspace, stateDir);
	expect(git("ls-files", "--others", "--exclude-standard").trim().split("\n")).toEqual([
		".bedrock/ledger.sqlite",
		"docs [a]12/.bedrock/ledger.sqlite",
		"docs a/.bedrock/ledger.sqlite",
	]);
	expect(readFileSync(exclude, "utf8").split("\n")).toEqual(["# keep", expect.any(String), ""]);
});

it("resolves an absolute Git common directory outside the workspace", () => {
	const { repo, git, exclude } = fixture(true);
	excludeStateDir(repo, state(repo));
	expect(git("ls-files", "--others", "--exclude-standard")).toBe("");
	expect(readFileSync(exclude, "utf8")).toContain("/.bedrock/\n");
});
