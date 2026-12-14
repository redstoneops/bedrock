// Stage beside each destination, then publish one file at a time. On failure,
// restore originals in reverse order unless another writer changed the result.
import {
	accessSync,
	chmodSync,
	constants,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface FileChange {
	absolute: string;
	relative: string;
	/** Omitted for a new file. An empty string represents a zero-byte file. */
	before?: string;
	/** Omitted for a deletion. */
	after?: string;
	/** Carry executable permissions when moving a file. */
	mode?: number;
}

export interface FileEdit extends FileChange {
	before: string;
	after: string;
}

interface Staged {
	file: FileChange;
	directory: string;
	original: string;
	pending: string;
	published?: boolean;
	recovery?: boolean;
}

function checkOriginal(file: FileChange) {
	const stat = lstatSync(file.absolute, { throwIfNoEntry: false });
	if (file.before === undefined) {
		if (file.after === undefined) throw new Error(`${file.relative} has no content.`);
		if (stat) throw new Error(`${file.relative} already exists. Choose a new destination.`);
		return;
	}
	if (!stat?.isFile()) throw new Error(`${file.relative} is not a regular file.`);
	if (!readFileSync(file.absolute).equals(Buffer.from(file.before))) {
		throw new Error(`${file.relative} changed during the edit. Read it again and retry.`);
	}
	if (file.before !== file.after) {
		if ((stat.mode & 0o222) === 0) throw new Error(`${file.relative} is read-only.`);
		accessSync(file.absolute, constants.W_OK);
	}
	return stat;
}

function stageFile(file: FileChange, staged: Staged[], created: Set<string>) {
	const stat = checkOriginal(file);
	if (file.before === file.after) return;
	if (stat && stat.nlink > 1) throw new Error(`${file.relative} has multiple links. Edit an independent file.`);
	const parent = dirname(file.absolute);
	if (!stat) {
		const first = mkdirSync(parent, { recursive: true });
		if (first) {
			for (let path = parent; path !== dirname(first); path = dirname(path)) created.add(path);
		}
	}
	const directory = mkdtempSync(join(parent, ".bedrock-edit-"));
	const original = join(directory, "original");
	const pending = join(directory, "pending");
	staged.push({ file, directory, original, pending });
	if (stat) linkSync(file.absolute, original);
	if (file.after !== undefined) {
		const mode = stat?.mode ?? file.mode;
		writeFileSync(pending, file.after, { flag: "wx", mode: mode === undefined ? 0o666 : 0o600 });
		if (mode !== undefined) chmodSync(pending, mode & 0o777);
	}
}

function restore(stage: Staged, rename: typeof renameSync) {
	const { file, original } = stage;
	if (file.after === undefined) {
		// A link creates the path only if no other writer restored it first.
		linkSync(original, file.absolute);
		return;
	}
	if (!lstatSync(file.absolute).isFile() || !readFileSync(file.absolute).equals(Buffer.from(file.after))) {
		throw new Error("file changed during rollback");
	}
	if (file.before === undefined) rmSync(file.absolute);
	else rename(original, file.absolute);
}

export function saveEdits(files: FileChange[], rename = renameSync): void {
	const staged: Staged[] = [];
	const created = new Set<string>();
	let complete = false;
	try {
		for (const file of files) stageFile(file, staged, created);
		for (const stage of staged) {
			const { file, pending } = stage;
			checkOriginal(file);
			if (file.after === undefined) rmSync(file.absolute);
			else if (file.before === undefined) linkSync(pending, file.absolute);
			else rename(pending, file.absolute);
			stage.published = true;
		}
		complete = true;
	} catch (error) {
		const recovery: string[] = [];
		for (const stage of staged.reverse()) {
			if (!stage.published) continue;
			try {
				restore(stage, rename);
			} catch {
				stage.recovery = stage.file.before !== undefined;
				recovery.push(
					stage.recovery
						? `${stage.file.relative} backed up at ${stage.original}`
						: `inspect ${stage.file.relative}`,
				);
			}
		}
		const status = recovery.length ? `Recovery needed: ${recovery.join(", ")}` : "No edits kept.";
		throw new Error(`${(error as Error).message} ${status}`);
	} finally {
		for (const stage of staged) {
			if (!stage.recovery) rmSync(stage.directory, { recursive: true, force: true });
		}
		if (!complete) {
			for (const path of [...created].sort((a, b) => b.length - a.length)) {
				try {
					rmdirSync(path);
				} catch {
					/* Never remove another process's files. */
				}
			}
		}
	}
}
