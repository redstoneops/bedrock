#!/bin/bash
# Bash 3.2 parses this complete block before doing any work, including on a pipe.
(
	set -eu
	if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
		cat <<'USAGE'
Usage
  ./install.sh [--ref <branch|tag|full-commit> | --local [checkout] | --status | --rollback]

Install or update Bedrock in ~/.local/bin from the public main branch.
  --ref       Select a Git ref or pin a full 40-character commit SHA.
  --local     Build committed HEAD from this checkout or the given directory.
  --status    Show the active commit and previous release.
  --rollback  Restore the previous release without downloading or rebuilding.

Requires Node.js >=22.19.0. Installation also uses Git, tar and npm.
USAGE
		exit 0
	fi
	if ! command -v node >/dev/null 2>&1 || ! node -e '
		var v = process.versions.node.split(".").map(Number);
		process.exit(v[0] > 22 || (v[0] === 22 && v[1] >= 19) ? 0 : 1)
	' </dev/null; then
		echo 'Bedrock needs Node.js >=22.19.0 on PATH. Install a current Node.js release and retry.' >&2
		exit 1
	fi

	# The required Node runtime also gives both BSD and GNU hosts the same
	# symlink and rename semantics. Child commands never consume installer input.
	node --disable-warning=ExperimentalWarning --input-type=commonjs - "${BASH_SOURCE[0]:-}" "$@" <<'BEDROCK_INSTALLER'
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const repository = "https://github.com/redstoneops/bedrock.git";
const home = process.env.HOME || "";
const base = path.join(home, ".local", "share", "bedrock");
const releases = path.join(base, "releases");
const bin = path.join(home, ".local", "bin");
const link = path.join(bin, "bedrock");
const entry = "packages/cli/bin/bedrock.js";
const marker = ".bedrock-release.json";
const sha = /^[0-9a-f]{40}$/i;
const releaseName = /^[0-9a-f]{8,40}\.[a-zA-Z0-9]{6}$/;
const [script, mode, value, ...extra] = process.argv.slice(2);

function command(program, args, cwd, capture = false) {
	const result = spawnSync(program, args, {
		cwd,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		encoding: "utf8",
		stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
	});
	if (result.error?.code === "ENOENT") throw new Error(`Install ${program} and make sure it is on PATH.`);
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${program} ${args[0]} failed (${result.signal || result.status}).`);
	return result.stdout?.trim();
}

function readJSON(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function release(name) {
	if (!releaseName.test(name)) throw new Error("Invalid Bedrock release name.");
	const dir = path.join(releases, name);
	const launcher = path.join(dir, entry);
	if (!fs.lstatSync(dir).isDirectory()) throw new Error("Expected a Bedrock release directory.");
	const cli = readJSON(path.join(dir, "packages/cli/package.json"));
	if (
		readJSON(path.join(dir, "package.json")).name !== "bedrock-monorepo" ||
		cli.name !== "@bedrock/cli" ||
		fs.realpathSync(launcher) !== path.join(fs.realpathSync(dir), entry)
	)
		throw new Error("Expected a Bedrock CLI release.");
	// Older hand-installed releases have a short SHA directory but no manifest.
	const metadata = path.join(dir, marker);
	const info = fs.existsSync(metadata) ? readJSON(metadata) : undefined;
	if (
		info !== undefined &&
		(info?.schema !== 1 ||
			!sha.test(info.commit) ||
			!info.commit.startsWith(name.split(".")[0]) ||
			(info.previous && !releaseName.test(info.previous)))
	)
		throw new Error("Invalid Bedrock release metadata.");
	return { name, dir, launcher, version: cli.version, commit: info?.commit, previous: info?.previous };
}

function current() {
	const stat = fs.lstatSync(link, { throwIfNoEntry: false });
	if (!stat) return;
	if (stat.isSymbolicLink()) {
		const target = path.resolve(bin, fs.readlinkSync(link));
		const [name] = path.relative(releases, target).split(path.sep);
		if (releaseName.test(name) && target === path.join(releases, name, entry)) return release(name);
	}
	throw new Error(`Refusing to replace ${link}. It is not a managed Bedrock symlink.`);
}

function smoke(item) {
	if (!fs.statSync(path.join(item.dir, "packages/cli/dist/main.js")).isFile())
		throw new Error("Missing compiled Bedrock CLI.");
	const version = command(item.launcher, ["--version"], item.dir, true);
	if (version !== `bedrock ${item.version}`) throw new Error("Bedrock failed its version check.");
}

function show(item) {
	console.log(`Bedrock ${item.version} · ${item.commit || "legacy " + item.name}`);
	console.log(`${link} -> ${item.launcher}`);
	if (item.previous) console.log(`Previous release  ${item.previous}`);
	if (!process.env.PATH?.split(path.delimiter).includes(bin))
		console.log('To use bedrock in this shell, run\n  export PATH="$HOME/.local/bin:$PATH"');
}

function activate(next, prior) {
	// Build first, then commit the new release and its rollback pointer with
	// a single rename. Never unlink a working launcher to make room.
	if (current()?.name !== prior?.name) throw new Error("The launcher changed during installation. Retry.");
	if (!prior) return fs.symlinkSync(next.launcher, link);
	const pending = path.join(bin, `.bedrock-${randomUUID()}`);
	fs.symlinkSync(next.launcher, pending);
	try {
		fs.renameSync(pending, link);
	} catch (error) {
		fs.unlinkSync(pending);
		throw error;
	}
}

function source(temp) {
	if (mode === "--local") {
		const checkout = path.resolve(value || (script ? path.dirname(script) : "."));
		const dir = command("git", ["rev-parse", "--show-toplevel"], checkout, true);
		console.log("Using committed HEAD. Uncommitted changes stay in the checkout.");
		return { dir, commit: command("git", ["rev-parse", "--verify", "HEAD^{commit}"], dir, true) };
	}
	const ref = value || "refs/heads/main";
	console.log(`Fetching ${repository} at ${ref}`);
	command("git", ["init", "--quiet"], temp);
	command("git", ["fetch", "--quiet", "--no-tags", "--depth=1", repository, ref], temp);
	const commit = command("git", ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], temp, true);
	if (sha.test(ref) && commit !== ref.toLowerCase()) throw new Error("Downloaded revision does not match --ref.");
	return { dir: temp, commit };
}

function install(prior) {
	const temp = fs.mkdtempSync(path.join(base, ".source-"));
	let staged;
	try {
		const { dir, commit } = source(temp);
		if (!sha.test(commit)) throw new Error("Could not resolve a full commit SHA.");
		const same = prior?.commit === commit;
		if (same) {
			try {
				smoke(prior);
				console.log("Already installed.");
				return prior;
			} catch {
				console.log("The existing build failed its check. Rebuilding it.");
			}
		}
		console.log(`Building Bedrock ${commit}`);
		const archive = path.join(temp, "source.tar");
		command("git", ["archive", "--format=tar", "--output", archive, commit], dir);
		staged = fs.mkdtempSync(path.join(releases, `${commit.slice(0, 12)}.`));
		command("tar", ["-xf", archive], staged);
		const next = release(path.basename(staged));
		next.commit = commit;
		next.previous = same ? prior.previous : prior?.name;
		command(
			"npm",
			["ci", "--ignore-scripts", "--include=dev", "--include=optional", "--no-audit", "--no-fund"],
			staged,
		);
		command("npm", ["run", "build", "--", "cli"], staged);
		smoke(next);
		fs.writeFileSync(
			path.join(staged, marker),
			JSON.stringify({ schema: 1, commit, previous: next.previous }) + "\n",
			{ flag: "wx", mode: 0o600, flush: true },
		);
		activate(next, prior);
		staged = undefined;
		return next;
	} finally {
		if (staged) fs.rmSync(staged, { recursive: true, force: true });
		fs.rmSync(temp, { recursive: true, force: true });
	}
}

function main() {
	if (!path.isAbsolute(home) || path.resolve(home) === path.parse(home).root)
		throw new Error("Set HOME to an absolute user directory.");
	if (
		extra.length ||
		![undefined, "--local", "--ref", "--status", "--rollback"].includes(mode) ||
		(mode === "--ref" && (!value || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value) || value.includes(".."))) ||
		(mode === "--local" && value?.startsWith("-")) ||
		(value !== undefined && mode !== "--ref" && mode !== "--local")
	) {
		process.exitCode = 2;
		throw new Error("Invalid arguments. Run install.sh --help.");
	}
	const active = current();
	if (mode === "--status") {
		if (!active) throw new Error(`Bedrock is not installed at ${link}.`);
		return show(active);
	}
	if (mode === "--rollback" && !active?.previous) throw new Error("No previous Bedrock release to restore.");
	fs.mkdirSync(releases, { recursive: true, mode: 0o700 });
	fs.mkdirSync(bin, { recursive: true });
	// A crashed installer loses this writer lock automatically. Metadata
	// belongs to each release, so no separate pointer file needs recovery.
	const lock = new DatabaseSync(path.join(base, "installer.sqlite"));
	try {
		lock.exec("BEGIN IMMEDIATE");
		const prior = current();
		if (mode === "--rollback") {
			if (!prior?.previous) throw new Error("No previous Bedrock release to restore.");
			const previous = release(prior.previous);
			smoke(previous);
			activate(previous, prior);
			show(previous);
		} else show(install(prior));
	} catch (error) {
		if (error.errcode === 5) throw new Error("Another Bedrock installation is running.");
		throw error;
	} finally {
		lock.close();
	}
}

try {
	main();
} catch (error) {
	console.error(`Bedrock install failed\n  ${error.message}`);
	process.exitCode ||= 1;
}
BEDROCK_INSTALLER
)
