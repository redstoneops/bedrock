// Exercise the real Bash wrapper, Git transport, npm ci and Bedrock launcher.
// Only the workspace build is tiny. No package downloads or global symlinks.
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const script = join(import.meta.dirname, "../../../install.sh");
const entry = "packages/cli/bin/bedrock.js";
const installer = readFileSync(script, "utf8");

function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "bedrock-installer-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home with spaces");
	const repo = join(root, "checkout");
	const bin = join(home, ".local/bin/bedrock");
	const base = join(home, ".local/share/bedrock");
	const releases = join(base, "releases");
	const config = join(home, ".bedrock", "config.yml");
	mkdirSync(dirname(config), { recursive: true });
	writeFileSync(config, "test settings");
	mkdirSync(join(repo, "packages/cli/bin"), { recursive: true });
	mkdirSync(join(repo, "skill"));
	copyFileSync(join(dirname(script), entry), join(repo, entry));
	chmodSync(join(repo, entry), 0o755);
	copyFileSync(script, join(repo, "install.sh"));
	chmodSync(join(repo, "install.sh"), 0o755);

	const env = {
		...process.env,
		HOME: home,
		BEDROCK_HOME: join(home, ".bedrock"),
		npm_config_cache: join(root, "cache"),
		npm_config_offline: "true",
		npm_config_update_notifier: "false",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `url.${pathToFileURL(repo).href}.insteadOf`,
		GIT_CONFIG_VALUE_0: "https://github.com/redstoneops/bedrock.git",
	};
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
			cwd: repo,
			env,
			encoding: "utf8",
		}).trim();
	git("init", "-q", "-b", "main");
	const pkg = { name: "bedrock-monorepo", private: true, scripts: { build: "node build.cjs", prepare: "exit 32" } };
	writeFileSync(join(repo, "package.json"), JSON.stringify(pkg));
	writeFileSync(
		join(repo, "package-lock.json"),
		JSON.stringify({ name: pkg.name, lockfileVersion: 3, packages: { "": { name: pkg.name } } }),
	);
	writeFileSync(
		join(repo, "build.cjs"),
		`
const fs = require("node:fs");
if (process.env.FAIL_BUILD || !fs.existsSync("skill/SKILL.md")) process.exit(17);
if (process.env.FIXTURE_NEW_OWNER === "1") {
  const bin = require("node:path").join(process.env.HOME, ".local/bin/bedrock");
  fs.unlinkSync(bin);
  fs.writeFileSync(bin, "another tool");
}
const {version} = require("./packages/cli/package.json");
fs.mkdirSync("packages/cli/dist", {recursive:true});
const text = process.env.BAD_BINARY ? "wrong executable" : "bedrock " + version;
fs.writeFileSync("packages/cli/dist/main.js", "console.log(" + JSON.stringify(text) + ")");
`,
	);
	const commit = (version: string) => {
		writeFileSync(join(repo, "skill/SKILL.md"), version);
		writeFileSync(
			join(repo, "packages/cli/package.json"),
			JSON.stringify({ name: "@bedrock/cli", type: "module", version }),
		);
		git("add", ".");
		git("commit", "-qm", version);
		return git("rev-parse", "HEAD");
	};
	const initial = commit("0.1.0");
	const run = (args: string[], extra: NodeJS.ProcessEnv = {}, pipe: boolean | string = false) =>
		spawnSync("/bin/bash", pipe ? ["-s", "--", ...args] : [join(repo, "install.sh"), ...args], {
			cwd: root,
			env: { ...env, ...extra },
			encoding: "utf8",
			input: typeof pipe === "string" ? pipe : pipe ? installer : undefined,
			timeout: 15_000,
		});
	const version = () => execFileSync(bin, ["--version"], { cwd: root, env, encoding: "utf8" }).trim();
	const selected = () => resolve(dirname(readlinkSync(bin)), "../../..");
	return { home, base, config, repo, releases, bin, git, initial, run, commit, version, selected };
}

describe.skipIf(process.platform === "win32")("user installer", () => {
	it("installs committed files, resumes idempotently, updates by public SHA and rolls back", () => {
		const { run, git, commit, initial, version, repo, bin, releases, selected, config } = sandbox();
		git("tag", "v1");
		writeFileSync(join(repo, "skill/SKILL.md"), "uncommitted");
		writeFileSync(join(repo, "local.txt"), "untracked");
		const first = run(["--local"]);
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toContain(initial);
		const active = readlinkSync(bin);
		expect(readFileSync(join(selected(), "skill/SKILL.md"), "utf8")).toBe("0.1.0");
		expect(existsSync(join(selected(), "local.txt"))).toBe(false);
		expect(version()).toBe("bedrock 0.1.0");
		expect(run(["--ref", "v1"], {}, true).stdout).toContain("Already installed");
		expect(readlinkSync(bin)).toBe(active);
		expect(readdirSync(releases)).toHaveLength(1);
		const updated = commit("0.2.0");
		const result = run(["--ref", updated], {}, true);
		expect(result.status, result.stderr).toBe(0);
		expect(version()).toBe("bedrock 0.2.0");
		expect(run(["--status"]).stdout).toContain(updated);
		expect(run([], {}, true).stdout).toContain("Already installed");
		expect(run(["--rollback"]).status).toBe(0);
		expect(readlinkSync(bin)).toBe(active);
		expect(version()).toBe("bedrock 0.1.0");
		expect(run(["--rollback"]).status).toBe(1);
		expect(readdirSync(releases)).toHaveLength(2);
		expect(readFileSync(config, "utf8")).toBe("test settings");
	});
	it("updates an existing direct symlink with no metadata and verifies rollback before switching", () => {
		const { run, commit, bin, releases, selected, version } = sandbox();
		expect(run(["--local"]).status).toBe(0);
		const old = selected();
		const legacy = join(releases, "a00e8bde.SAUDYf");
		rmSync(join(old, ".bedrock-release.json"));
		renameSync(old, legacy);
		rmSync(bin);
		symlinkSync(join(legacy, entry), bin);
		commit("0.2.0");
		expect(run(["--local"]).status).toBe(0);
		const active = readlinkSync(bin);
		const compiled = join(legacy, "packages/cli/dist/main.js");
		const saved = readFileSync(compiled);
		writeFileSync(compiled, "process.exit(3)");
		expect(run(["--rollback"]).status).toBe(1);
		expect(readlinkSync(bin)).toBe(active);
		writeFileSync(compiled, saved);
		expect(run(["--rollback"]).status).toBe(0);
		expect(selected()).toBe(legacy);
		expect(version()).toBe("bedrock 0.1.0");
	});
	it("keeps the working release on fetch, build or binary failures and releases its lock", () => {
		const { run, commit, repo, version, releases, bin, base } = sandbox();
		expect(run(["--local", repo], {}, true).status).toBe(0);
		const active = readlinkSync(bin);
		commit("0.2.0");
		for (const failed of [
			run(["--ref", "absent"]),
			run(["--local"], { FAIL_BUILD: "1" }),
			run(["--local"], { BAD_BINARY: "1" }),
		]) {
			expect(failed.status, failed.stderr).toBe(1);
		}
		expect(readlinkSync(bin)).toBe(active);
		expect(version()).toBe("bedrock 0.1.0");
		expect(readdirSync(releases)).toHaveLength(1);
		const owner = new DatabaseSync(join(base, "installer.sqlite"));
		try {
			owner.exec("BEGIN IMMEDIATE");
			expect(run(["--local"]).stderr).toContain("Another Bedrock installation");
			expect(readlinkSync(bin)).toBe(active);
		} finally {
			owner.close();
		}
		expect(run(["--local"]).status).toBe(0);
		expect(version()).toBe("bedrock 0.2.0");
	});
	it("repairs a missing build at the same SHA and keeps the last working rollback", () => {
		const { run, commit, selected, version } = sandbox();
		expect(run(["--local"]).status).toBe(0);
		commit("0.2.0");
		expect(run(["--local"]).status).toBe(0);
		const damaged = selected();
		rmSync(join(damaged, "packages/cli/dist/main.js"));
		const retry = run(["--local"]);
		expect(retry.status, retry.stderr).toBe(0);
		expect(selected()).not.toBe(damaged);
		expect(version()).toBe("bedrock 0.2.0");
		expect(run(["--rollback"]).status).toBe(0);
		expect(version()).toBe("bedrock 0.1.0");
	});
	it("rechecks ownership when another tool takes over during the build", () => {
		const { run, bin, commit, releases } = sandbox();
		expect(run(["--local"]).status).toBe(0);
		commit("0.2.0");
		const changed = run(["--local"], { FIXTURE_NEW_OWNER: "1" });
		expect(changed.status).toBe(1);
		expect(changed.stderr).toContain("Refusing to replace");
		expect(readFileSync(bin, "utf8")).toBe("another tool");
		expect(readdirSync(releases)).toHaveLength(1);
	});
	it("does not start installation from a truncated pipe", () => {
		const { run, repo, base } = sandbox();
		const truncated = installer.slice(0, installer.lastIndexOf("\n)"));
		const result = run(["--local", repo], {}, truncated);
		expect(result.status).not.toBe(0);
		expect(existsSync(base)).toBe(false);
	});
	it("leaves unrelated files, symlinks and dangling links in place", () => {
		const { run, bin, home, base } = sandbox();
		mkdirSync(dirname(bin), { recursive: true });
		writeFileSync(bin, "third party");
		expect(run(["--local"]).stderr).toContain("Refusing to replace");
		expect(readFileSync(bin, "utf8")).toBe("third party");
		rmSync(bin);
		const other = join(home, "other");
		symlinkSync(other, bin);
		expect(run(["--local"]).status).toBe(1);
		writeFileSync(other, "other launcher");
		expect(run(["--local"]).status).toBe(1);
		expect(readlinkSync(bin)).toBe(other);
		expect(readFileSync(other, "utf8")).toBe("other launcher");
		expect(existsSync(base)).toBe(false);
	});
	it("checks the runtime, HOME and argument shape before writing", () => {
		const { home, base, run } = sandbox();
		for (const args of [
			["--ref"],
			["--ref", "main:other"],
			["--ref", "--help"],
			["--local", "--rollback"],
			["--bad"],
		]) {
			expect(run(args).status).toBe(2);
		}
		expect(run(["--local"], { HOME: "" }).status).toBe(1);
		const node = join(home, "node");
		writeFileSync(node, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		expect(run(["--local"], { PATH: `${home}:${process.env.PATH}` }).stderr).toContain("Node.js >=22.19.0");
		expect(existsSync(base)).toBe(false);
	});
});
