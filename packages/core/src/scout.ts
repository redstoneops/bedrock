// @bedrock/core: the scout. A cheap, fast pass that maps the repo before anything else runs.

import { spawnSync } from "node:child_process";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { type PackageMetadata, readPackageMetadata } from "@bedrock/gate";
import type { Mission, ScoutReport } from "@bedrock/protocol";

/** Directories that say nothing about the language mix. */
const SKIP = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"coverage",
	".next",
	"target",
	"__pycache__",
	".venv",
	".lake",
	"zig-out",
	".zig-cache",
	"vendor",
	"refs",
]);

const LANGUAGE_BY_EXT: Record<string, string> = {
	".ts": "TypeScript",
	".tsx": "TypeScript",
	".js": "JavaScript",
	".jsx": "JavaScript",
	".mjs": "JavaScript",
	".cjs": "JavaScript",
	".py": "Python",
	".rs": "Rust",
	".go": "Go",
	".lean": "Lean",
	".zig": "Zig",
	".java": "Java",
	".kt": "Kotlin",
	".rb": "Ruby",
	".php": "PHP",
	".c": "C",
	".h": "C",
	".cc": "C++",
	".cpp": "C++",
	".hpp": "C++",
	".cs": "C#",
	".swift": "Swift",
	".sh": "Shell",
	".sql": "SQL",
};

export const PROJECT_CONTEXT_FILES = ["AGENTS.md", ".agents/CONTEXT.md", ".bedrock/CONTEXT.md"] as const;

const CONTEXT_FILES = [
	...PROJECT_CONTEXT_FILES,
	"CLAUDE.md",
	"README.md",
	"CONTRIBUTING.md",
	".cursorrules",
	".github/copilot-instructions.md",
];

export interface ScoutOptions {
	workspace: string;
	mission?: Mission;
	/** Full diagnostics by default. The mission requests just the services it will use. */
	probes?: "all" | "python" | "none";
	/** Cap the walk for very large repositories. */
	maxFiles?: number;
}

function git(workspace: string, args: string[]): string | undefined {
	const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	return result.status === 0 ? result.stdout.trim() : undefined;
}

// One advisory status snapshot. Never reuse it for gate hashes or delivery checks.
function scoutRevision(workspace: string): ScoutReport["vcs"] {
	const status = git(workspace, [
		"--no-optional-locks",
		"status",
		"--porcelain=v2",
		"--branch",
		"--no-ahead-behind",
		"--no-renames",
		"-z",
	]);
	if (!status) return;
	let commit: string | undefined;
	let branch: string | undefined;
	let clean = true;
	for (const record of status.split("\0")) {
		if (record.startsWith("# branch.oid ")) commit = record.slice("# branch.oid ".length);
		else if (record.startsWith("# branch.head ")) branch = record.slice("# branch.head ".length);
		else if (record && !record.startsWith("# ")) {
			clean = false;
			break;
		}
	}
	if (!branch || !commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return;
	return { kind: "git", branch: branch === "(detached)" ? "HEAD" : branch, commit, clean };
}

function countLanguages(
	workspace: string,
	maxFiles = 50_000,
): { languages: Array<{ name: string; files: number }>; total: number } {
	const counts = new Map<string, number>();
	let total = 0;
	const visit = (dir: string) => {
		if (total >= maxFiles) return;
		let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (total >= maxFiles) return;
			if (SKIP.has(entry.name)) continue;
			const absolute = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name.startsWith(".") && entry.name !== ".agents" && entry.name !== ".github") continue;
				visit(absolute);
			} else if (entry.isFile()) {
				const ext = entry.name.slice(entry.name.lastIndexOf("."));
				const language = LANGUAGE_BY_EXT[ext];
				if (language) {
					counts.set(language, (counts.get(language) ?? 0) + 1);
					total++;
				}
			}
		}
	};
	visit(workspace);
	const languages = [...counts.entries()]
		.map(([name, files]) => ({ name, files }))
		.sort((a, b) => b.files - a.files)
		.slice(0, 8);
	return { languages, total };
}

export const PACKAGE_WARNING =
	"Could not read package.json as a JSON object. Package scripts were skipped during discovery.";

/** The canonical commands for the repository, preferring scripts the project defines. */
export function detectCommands(workspace: string): ScoutReport["commands"] {
	return projectCommands(workspace, readPackageMetadata(workspace));
}

function projectCommands(workspace: string, pkg: PackageMetadata): ScoutReport["commands"] {
	const commands: ScoutReport["commands"] = {};
	if (pkg.status === "ready") {
		const { scripts } = pkg;
		const hasBun = existsSync(join(workspace, "bun.lockb")) || existsSync(join(workspace, "bun.lock"));
		const hasPnpm = existsSync(join(workspace, "pnpm-lock.yaml"));
		const hasYarn = existsSync(join(workspace, "yarn.lock"));
		const binary = hasBun ? "bun run" : hasPnpm ? "pnpm run" : hasYarn ? "yarn" : "npm run";
		if (scripts.build) commands.build = `${binary} build`;
		if (scripts.test) commands.test = `${binary} test`;
		if (scripts.typecheck) commands.typecheck = `${binary} typecheck`;
		else if (scripts["type-check"]) commands.typecheck = `${binary} type-check`;
		if (scripts.lint) commands.lint = `${binary} lint`;
		else if (scripts.check) commands.lint = `${binary} check`;
		if (scripts.format) commands.format = `${binary} format`;
		if (hasBun) commands.install = "bun install";
		else if (hasPnpm) commands.install = "pnpm install --frozen-lockfile";
		else if (hasYarn) commands.install = "yarn install --frozen-lockfile";
		else if (existsSync(join(workspace, "package-lock.json"))) commands.install = "npm ci --ignore-scripts";
	}
	if (existsSync(join(workspace, "Cargo.toml"))) {
		commands.build ??= "cargo build";
		commands.test ??= "cargo test";
	}
	if (existsSync(join(workspace, "lakefile.lean")) || existsSync(join(workspace, "lakefile.toml"))) {
		commands.build ??= "lake build";
	}
	if (existsSync(join(workspace, "build.zig"))) {
		commands.build ??= "zig build";
		commands.test ??= "zig build test";
	}
	if (
		existsSync(join(workspace, "pyproject.toml")) ||
		existsSync(join(workspace, "pytest.ini")) ||
		existsSync(join(workspace, "setup.py"))
	) {
		const hasUv = existsSync(join(workspace, "uv.lock"));
		commands.test ??= hasUv ? "uv run pytest -q" : "python3 -m pytest -q";
		commands.install ??= hasUv ? "uv sync" : undefined;
		commands.lint ??= existsSync(join(workspace, "ruff.toml")) ? "ruff check ." : undefined;
	}
	if (existsSync(join(workspace, "go.mod"))) {
		commands.build ??= "go build ./...";
		commands.test ??= "go test ./...";
	}
	if (existsSync(join(workspace, "Makefile"))) {
		const makefile = readFileSync(join(workspace, "Makefile"), "utf8");
		if (/^test:/m.test(makefile)) commands.test ??= "make test";
		if (/^build:/m.test(makefile)) commands.build ??= "make build";
		if (/^lint:/m.test(makefile)) commands.lint ??= "make lint";
	}
	return commands;
}

/** Probes the toolchain, once, so the gate does not discover a missing compiler mid-run. */
function probeEnvironment(selection: ScoutOptions["probes"]): ScoutReport["services"] {
	if (selection === "none") return [];
	const probes: Array<[string, string[]]> = [
		["node", ["node", "--version"]],
		["npm", ["npm", "--version"]],
		["python3", ["python3", "--version"]],
		["git", ["git", "--version"]],
		["docker", ["docker", "--version"]],
		["rg", ["rg", "--version"]],
		["cargo", ["cargo", "--version"]],
		["rustc", ["rustc", "--version"]],
		["go", ["go", "version"]],
		["lean", ["lean", "--version"]],
		["z3", ["z3", "--version"]],
	];
	return probes
		.filter(([name]) => selection !== "python" || name === "python3")
		.map(([name, command]) => {
			const result = spawnSync(command[0], command.slice(1), { encoding: "utf8", timeout: 2_500 });
			return {
				name,
				reachable: result.status === 0,
				detail: result.status === 0 ? (result.stdout.split("\n")[0] ?? "").trim() : "not found",
			};
		});
}

function buildSystem(workspace: string, pkg: PackageMetadata): string | undefined {
	if (pkg.status === "ready") {
		if (pkg.workspaces) return "npm workspaces";
		return pkg.packageManager ?? "npm";
	}
	if (existsSync(join(workspace, "Cargo.toml"))) return "cargo";
	if (existsSync(join(workspace, "lakefile.lean")) || existsSync(join(workspace, "lakefile.toml"))) return "lean/lake";
	if (existsSync(join(workspace, "build.zig"))) return "zig";
	if (existsSync(join(workspace, "pyproject.toml"))) return "python";
	if (existsSync(join(workspace, "go.mod"))) return "go modules";
	if (existsSync(join(workspace, "Makefile"))) return "make";
	return undefined;
}

/**
 * Produces the ScoutReport. Everything here is cheap and deterministic: no model
 * calls, no network. The report is what the gate compiler and the strategist see.
 */
export function scout(options: ScoutOptions): ScoutReport {
	const { workspace } = options;
	const { languages, total } = countLanguages(workspace, options.maxFiles);
	const vcs = scoutRevision(workspace);
	const contextFiles = CONTEXT_FILES.filter((file) => projectPath(workspace, file, "file"));
	const pkg = readPackageMetadata(workspace);
	const commands = projectCommands(workspace, pkg);
	const notes: string[] = [];
	if (pkg.status === "invalid") notes.push(PACKAGE_WARNING);
	if (total > 20_000) notes.push(`large repository: ${total} source files; reads should be scoped`);
	if (languages[0] && languages[0].files > 0)
		notes.push(`primary language: ${languages[0].name} (${languages[0].files} files)`);
	if (!commands.test) notes.push("no test command detected");
	if (contextFiles.length > 0) notes.push(`context files present: ${contextFiles.join(", ")}`);
	const projectSkills = discoverProjectSkills(workspace);
	for (const skill of projectSkills) {
		notes.push(`project skill ${skill.name} (${skill.path}): ${skill.description || "no description"}`);
	}
	const head = vcs ? git(workspace, ["log", "-1", "--pretty=%s", vcs.commit, "--"]) : undefined;
	if (head) notes.push(`HEAD: ${head}`);

	return {
		missionId: options.mission?.id ?? ("" as ScoutReport["missionId"]),
		createdAt: new Date().toISOString(),
		root: workspace,
		vcs,
		languages,
		buildSystem: buildSystem(workspace, pkg),
		commands,
		contextFiles,
		notes,
		services: probeEnvironment(options.probes),
	};
}

/** Only load instructions from real directories and regular files inside this checkout. */
function projectPath(workspace: string, relative: string, kind: "file" | "directory"): string | undefined {
	if (isAbsolute(relative)) return undefined;
	const pieces = relative.split(/[\\/]/);
	let path = workspace;
	try {
		for (const [index, piece] of pieces.entries()) {
			if (!piece || piece === "..") return undefined;
			path = join(path, piece);
			const stat = lstatSync(path);
			if (index === pieces.length - 1 && kind === "file" ? !stat.isFile() : !stat.isDirectory()) return undefined;
		}
		return path;
	} catch {
		return undefined;
	}
}

/** Bound both disk reads and prompt size, keeping partial UTF-8 characters out of the prompt. */
function projectText(workspace: string, file: string, maxBytes: number): string | undefined {
	const path = projectPath(workspace, file, "file");
	if (!path || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return undefined;
		const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
		const length = readSync(fd, buffer);
		const bytes = buffer.subarray(0, length);
		if (bytes.includes(0)) return undefined;
		const truncated = length < stat.size;
		const content = new TextDecoder().decode(bytes, { stream: truncated });
		return truncated ? `${content}\n(truncated)` : content;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Project-specific workflows take precedence over Bedrock-specific workflows. */
export function discoverProjectSkills(workspace: string): Array<{ name: string; description: string; path: string }> {
	const found: Array<{ name: string; description: string; path: string }> = [];
	const seen = new Set<string>();
	for (const relRoot of [".agents/skills", ".bedrock/skills"]) {
		const root = projectPath(workspace, relRoot, "directory");
		if (!root) continue;
		let entries: Array<{ name: string; isDirectory: () => boolean }>;
		try {
			entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			continue;
		}
		for (const entry of entries) {
			const name = entry.name;
			if (!entry.isDirectory() || seen.has(name) || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
				continue;
			const path = `${relRoot}/${name}/SKILL.md`;
			const raw = projectText(workspace, path, 2048);
			if (!raw?.trim()) continue;
			const description =
				/^description:[ \t]*(.+)$/m
					.exec(raw)?.[1]
					.trim()
					.replace(/^["']|["']$/g, "")
					.slice(0, 140) ?? "";
			seen.add(name);
			found.push({ name, description, path });
		}
	}
	return found;
}

/** Reads a bounded prefix per file and keeps equally named contexts distinguishable. */
export function readContextFiles(workspace: string, files: readonly string[], maxBytes = 12_000): string {
	const parts: string[] = [];
	for (const file of files) {
		const content = projectText(workspace, file, maxBytes);
		if (content?.trim()) parts.push(`### ${file}\n${content}`);
	}
	return parts.join("\n\n");
}
