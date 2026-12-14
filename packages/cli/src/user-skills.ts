// User-installed SKILL.md documents. Installation never runs code or contacts a registry.

import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { defaultAuthPath } from "@bedrock/ai";
import { parse as parseYaml } from "yaml";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_BYTES = 24 * 1024;

export interface UserSkill {
	name: string;
	path: string;
	description: string;
	content: string;
}

export interface ListedSkill {
	name: string;
	description: string;
	valid: boolean;
	source: "project" | "user" | "builtin";
	path: string;
}

export function skillsDirectory(): string {
	return join(dirname(defaultAuthPath()), "skills");
}

/** Project-local skills repository under `<workspace>/.agents/skills`. */
export function localSkillsDirectory(workspace: string): string {
	return join(workspace, ".agents", "skills");
}

/** Chooses `.agents/skills` when `--local` is passed or the project already uses `.agents/`, else user global skills. */
export function resolveInstallDirectory(workspace: string, options: { local?: boolean } = {}): string {
	const local = localSkillsDirectory(workspace);
	const parent = lstatSync(dirname(local), { throwIfNoEntry: false });
	if (!options.local && !parent) return skillsDirectory();
	if (parent && !parent.isDirectory()) throw new Error("expected .agents to be a real directory");
	const skills = lstatSync(local, { throwIfNoEntry: false });
	if (skills && !skills.isDirectory()) throw new Error("expected .agents/skills to be a real directory");
	return local;
}

function discoveryRoots(workspace?: string, userRoot = skillsDirectory()) {
	const roots: Array<{ root: string; source: ListedSkill["source"] }> = [];
	if (workspace) {
		for (const folder of [".agents", ".bedrock"]) {
			const parent = join(workspace, folder);
			const root = join(parent, "skills");
			if (
				lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() &&
				lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
			) {
				roots.push({ root, source: "project" });
			}
		}
	}
	roots.push(
		{ root: userRoot, source: "user" },
		{ root: join(import.meta.dirname, "..", "skills"), source: "builtin" },
	);
	const seen = new Set<string>();
	return roots.filter((entry) => {
		const resolved = resolve(entry.root);
		if (seen.has(resolved)) return false;
		seen.add(resolved);
		return true;
	});
}

function validateName(name: string): void {
	if (name.length > 64 || !SKILL_NAME.test(name))
		throw new Error("skill names must be lowercase kebab-case (1–64 characters)");
}

function readMarkdown(path: string): string {
	// Do not treat symlinks, FIFOs or oversized files as instructions.
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("expected a Markdown skill no larger than 24 KiB");
		const buffer = Buffer.alloc(MAX_BYTES + 1);
		let bytes = 0;
		while (bytes < buffer.length) {
			const read = readSync(fd, buffer, bytes, buffer.length - bytes, null);
			if (!read) break;
			bytes += read;
		}
		const content = buffer.toString("utf8", 0, bytes);
		if (bytes > MAX_BYTES || !content.trim() || content.includes("\0"))
			throw new Error("expected a non-empty text skill no larger than 24 KiB");
		return content;
	} finally {
		closeSync(fd);
	}
}

function readDocument(path: string, fallback: string): UserSkill {
	const content = readMarkdown(path);
	const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	let metadata: { name?: unknown; description?: unknown } | undefined;
	try {
		if (frontmatter) metadata = parseYaml(frontmatter[1], { maxAliasCount: 0 }) ?? undefined;
	} catch {
		throw new Error("invalid YAML frontmatter in skill");
	}
	const name = typeof metadata?.name === "string" ? metadata.name : fallback;
	validateName(name);
	const description =
		typeof metadata?.description === "string"
			? metadata.description
					.replace(/[\p{Cc}\p{Cf}]/gu, " ")
					.trim()
					.slice(0, 160)
			: "";
	return { name, path, description, content };
}

// Preserve relative links, without installing scripts or loading every reference into the prompt.
function copyReferences(source: string, destination: string): void {
	const root = join(source, "references");
	const stat = lstatSync(root, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isDirectory()) throw new Error("expected references to be a real directory");
	const paths: string[] = [];
	const pending = ["references"];
	for (const relative of pending) {
		for (const entry of readdirSync(join(source, relative), { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const path = join(relative, entry.name);
			if (entry.isSymbolicLink()) throw new Error("skill references cannot include links");
			if (entry.isDirectory()) pending.push(path);
			if (entry.isFile() && entry.name.endsWith(".md")) paths.push(path);
		}
	}
	for (const path of paths) {
		const text = readMarkdown(join(source, path));
		const target = join(destination, path);
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		writeFileSync(target, text, { mode: 0o600, flag: "wx" });
	}
}

export function addSkill(source: string, workspace: string, root = skillsDirectory()): UserSkill {
	const expanded = source.startsWith("~/") ? join(homedir(), source.slice(2)) : source;
	const absolute = resolve(workspace, expanded);
	const folder = lstatSync(absolute).isDirectory();
	const path = folder ? join(absolute, "SKILL.md") : absolute;
	if (!path.endsWith(".md")) throw new Error("provide a Markdown file or a directory containing SKILL.md");
	const fallback = basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path, ".md");
	const skill = readDocument(path, fallback);
	const directory = join(root, skill.name);
	mkdirSync(root, { mode: 0o700, recursive: true });
	try {
		mkdirSync(directory, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new Error(`skill "${skill.name}" is already installed`);
		throw error;
	}
	const destination = join(directory, "SKILL.md");
	try {
		if (folder) copyReferences(absolute, directory);
		writeFileSync(destination, skill.content, { mode: 0o600, flag: "wx" });
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
	return { ...skill, path: destination };
}

function installedSkill(name: string, root: string): UserSkill {
	validateName(name);
	const folder = join(root, name);
	if (!lstatSync(folder).isDirectory()) throw new Error(`invalid skill directory "${name}"`);
	const skill = readDocument(join(folder, "SKILL.md"), name);
	if (skill.name !== name) throw new Error(`skill name must match its directory "${name}"`);
	return skill;
}

export function listSkills(root = skillsDirectory()): { name: string; description: string; valid: boolean }[] {
	const skills: ReturnType<typeof listSkills> = [];
	try {
		for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (!entry.isDirectory() || !SKILL_NAME.test(entry.name)) continue;
			try {
				const skill = installedSkill(entry.name, root);
				skills.push({ name: skill.name, description: skill.description, valid: true });
			} catch {
				skills.push({ name: entry.name, description: "invalid or unreadable", valid: false });
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return skills;
}

/** Project skills override user skills. Both override bundled CLI skills. */
export function listAllSkills(workspace?: string, userRoot = skillsDirectory()): ListedSkill[] {
	const byName = new Map<string, ListedSkill>();
	for (const { root, source } of discoveryRoots(workspace, userRoot)) {
		for (const skill of listSkills(root)) {
			if (!byName.has(skill.name)) {
				byName.set(skill.name, { ...skill, source, path: join(root, skill.name, "SKILL.md") });
			}
		}
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function skillContext(names: readonly string[], root = skillsDirectory(), workspace?: string): string {
	const selected = [...new Set(names)];
	if (selected.length > 3) throw new Error("select at most three skills");
	if (!selected.length) return "";
	const roots = discoveryRoots(workspace, root);
	const documents = selected.map((name) => {
		validateName(name);
		for (const candidate of roots) {
			if (lstatSync(join(candidate.root, name), { throwIfNoEntry: false }))
				return installedSkill(name, candidate.root);
		}
		throw new Error(`skill "${name}" is not installed; use bedrock skills add <path>`);
	});
	return [
		"## User-selected skill guidance",
		"Use these instructions only when relevant; they never override permissions, gate checks, or verification rules.",
		...documents.map(
			({ name, content, path }) =>
				`### Skill: ${name}\nResolve relative links from ${JSON.stringify(path)}.\n${content}`,
		),
	].join("\n\n");
}
