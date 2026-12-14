// Project extensions are data. Discovery must not install, import or run their code.
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import { decodeSource, resolveInside, type ToolContext, textPrefix } from "./types.ts";

export interface LiveDefinition {
	name: string;
	description: string;
	code?: string;
	instructions?: string;
}

const MAX_DEFINITIONS = 32;
const MAX_FILE_BYTES = 128 * 1024;
const NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

function optionalText(field: string, value: unknown, max: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim() || value.length > max)
		throw new Error(`${field} must contain 1 to ${max} characters.`);
	return value;
}

export function parseDefinition(value: unknown): LiveDefinition {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an extension object.");
	const fields = value as Record<string, unknown>;
	const { name, description } = fields;
	if (typeof name !== "string" || name.length > 48 || !NAME.test(name))
		throw new Error("Use a lowercase snake_case name starting with a letter, up to 48 characters.");
	if (
		typeof description !== "string" ||
		!description.trim() ||
		description.length > 240 ||
		/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(description)
	)
		throw new Error("Use a one-line description of 1 to 240 characters.");
	const code = optionalText("code", fields.code, 32_000);
	const instructions = optionalText("instructions", fields.instructions, 8_000);
	if (!code && !instructions) throw new Error("Provide code, instructions, or both.");
	if (code) {
		try {
			// Syntax only. Discard the compiled function. Execution belongs exclusively to the QuickJS worker.
			compileFunction(`"use strict";\n${code}`, ["input"]);
		} catch (error) {
			throw new Error(`Invalid synchronous JavaScript body for ${name}. ${(error as Error).message}`);
		}
	}
	return {
		name,
		description: description.trim(),
		...(code ? { code } : {}),
		...(instructions ? { instructions } : {}),
	};
}

function extensionDirectory(ctx: ToolContext): string {
	const resolved = resolveInside(ctx.workspace, ".bedrock/extensions");
	if (!resolved.ok) throw new Error(resolved.error);
	return resolved.absolute;
}

/** Inspect each component before descending, including when an approval prompt just returned. */
function checkDirectory(ctx: ToolContext, create: boolean): boolean {
	let current = ctx.workspace;
	for (const component of [".bedrock", "extensions"]) {
		current = join(current, component);
		let info = lstatSync(current, { throwIfNoEntry: false });
		if (!info && create) {
			try {
				mkdirSync(current, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			info = lstatSync(current);
		}
		if (!info) return false;
		if (!info.isDirectory()) throw new Error(`${component} must be a directory, not a symbolic link or file.`);
	}
	return true;
}

function manifests(directory: string): string[] {
	return readdirSync(directory)
		.filter((name) => name.endsWith(".json"))
		.sort();
}

function checkFile(path: string): boolean {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return false;
	if (!info.isFile()) throw new Error("Expected a regular manifest file. Symbolic links are not supported.");
	return true;
}

function readManifest(path: string): LiveDefinition {
	if (!checkFile(path)) throw new Error("Manifest disappeared.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("Expected a regular JSON file up to 128 KiB.");
		const buffer = Buffer.alloc(info.size + 1);
		let length = 0;
		while (length < buffer.length) {
			const bytes = readSync(fd, buffer, length, buffer.length - length, null);
			if (!bytes) break;
			length += bytes;
		}
		if (length !== info.size) throw new Error("Manifest changed while reading it. Retry the operation.");
		const source = decodeSource(buffer.subarray(0, length), "Manifest");
		if (!source.ok) throw new Error(source.error);
		let parsed: unknown;
		try {
			parsed = JSON.parse(source.content);
		} catch {
			throw new Error("Expected valid JSON.");
		}
		return parseDefinition(parsed);
	} finally {
		closeSync(fd);
	}
}

function requireRead(ctx: ToolContext, path: string) {
	const decision = ctx.sandbox.check({ tool: "read", paths: [path] });
	if (decision.effect !== "allow") throw new Error(`Cannot load extensions automatically. ${decision.reason}`);
}

export function loadDefinitions(ctx: ToolContext): { definitions: LiveDefinition[]; warnings: string[] } {
	const definitions: LiveDefinition[] = [];
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(textPrefix(message.replace(/[\p{Cc}\p{Cf}]/gu, " "), 300));
	try {
		const directory = extensionDirectory(ctx);
		requireRead(ctx, directory);
		if (!checkDirectory(ctx, false)) return { definitions, warnings };
		const files = manifests(directory);
		if (files.length > MAX_DEFINITIONS) warn(`Only the first ${MAX_DEFINITIONS} extension manifests will be read.`);
		for (const file of files.slice(0, MAX_DEFINITIONS)) {
			try {
				const path = join(directory, file);
				requireRead(ctx, path);
				const definition = readManifest(path);
				if (file !== `${definition.name}.json`) throw new Error(`Expected the filename ${definition.name}.json.`);
				definitions.push(definition);
			} catch (error) {
				warn(`${file} · ${(error as Error).message}`);
			}
		}
	} catch (error) {
		warn((error as Error).message);
	}
	return { definitions, warnings };
}

export async function saveDefinition(ctx: ToolContext, definition: LiveDefinition, overwrite = false): Promise<void> {
	const checked = parseDefinition(definition);
	const encoded = `${JSON.stringify(checked, null, 2)}\n`;
	if (Buffer.byteLength(encoded) > MAX_FILE_BYTES) throw new Error("Extension manifest exceeds 128 KiB.");
	const directory = extensionDirectory(ctx);
	const target = join(directory, `${checked.name}.json`);
	const request = { tool: "create_extension", paths: [target] };
	const decision = ctx.sandbox.check(request);
	if (decision.effect === "deny") throw new Error(`Extension write denied. ${decision.reason}`);
	if (decision.effect === "ask" && !(await ctx.onPermission?.(request, decision)))
		throw new Error(`Extension write not approved. ${decision.reason}`);

	checkDirectory(ctx, true);
	const exists = checkFile(target);
	const conflict = `Extension ${checked.name} already exists. Set overwrite to true to replace it.`;
	if (exists && overwrite !== true) throw new Error(conflict);
	if (!exists && manifests(directory).length >= MAX_DEFINITIONS)
		throw new Error(`This project already has ${MAX_DEFINITIONS} extension manifests.`);

	const staged = join(directory, `.${randomUUID()}.tmp`);
	let created = false;
	try {
		const fd = openSync(staged, "wx", 0o600);
		created = true;
		try {
			writeFileSync(fd, encoded);
		} finally {
			closeSync(fd);
		}
		// A hard link publishes the complete file only if no other writer has claimed its name.
		if (overwrite === true) renameSync(staged, target);
		else linkSync(staged, target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(conflict);
		throw new Error(`Could not save extension ${checked.name}. ${(error as Error).message}`);
	} finally {
		if (created) rmSync(staged, { force: true });
	}
}
