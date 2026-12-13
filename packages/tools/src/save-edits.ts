// Publish one file per rename. A failure later in the batch restores the
// originals from private sibling directories, in reverse publication order.
import {
	accessSync,
	chmodSync,
	constants,
	linkSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface FileEdit {
	absolute: string;
	relative: string;
	before: string;
	after: string;
}

interface Staged {
	file: FileEdit;
	directory: string;
	original: string;
	pending: string;
	published?: boolean;
	recovery?: boolean;
}

function checkOriginal(file: FileEdit) {
	const stat = lstatSync(file.absolute);
	if (!stat.isFile()) throw new Error(`${file.relative} is not a regular file.`);
	if (!readFileSync(file.absolute).equals(Buffer.from(file.before))) {
		throw new Error(`${file.relative} changed during the edit. Read it again and retry.`);
	}
	if (file.before !== file.after) {
		if ((stat.mode & 0o222) === 0) throw new Error(`${file.relative} is read-only.`);
		accessSync(file.absolute, constants.W_OK);
	}
	return stat;
}

export function saveEdits(files: FileEdit[], rename = renameSync): void {
	const staged: Staged[] = [];
	try {
		for (const file of files) {
			const stat = checkOriginal(file);
			if (file.before === file.after) continue;
			if (stat.nlink > 1) throw new Error(`${file.relative} has multiple links. Edit an independent file.`);
			const directory = mkdtempSync(join(dirname(file.absolute), ".bedrock-edit-"));
			const original = join(directory, "original");
			const pending = join(directory, "pending");
			staged.push({ file, directory, original, pending });
			linkSync(file.absolute, original);
			writeFileSync(pending, file.after, { flag: "wx", mode: 0o600 });
			chmodSync(pending, stat.mode & 0o777);
		}
		for (const stage of staged) {
			checkOriginal(stage.file);
			rename(stage.pending, stage.file.absolute);
			stage.published = true;
		}
	} catch (error) {
		const recovery: string[] = [];
		for (const stage of staged.reverse()) {
			if (!stage.published) continue;
			try {
				// A concurrent edit must not be overwritten by rollback.
				if (!readFileSync(stage.file.absolute).equals(Buffer.from(stage.file.after))) {
					throw new Error("file changed during rollback");
				}
				rename(stage.original, stage.file.absolute);
			} catch {
				stage.recovery = true;
				recovery.push(`${stage.file.relative} backed up at ${stage.original}`);
			}
		}
		const status = recovery.length ? `Recovery needed: ${recovery.join(", ")}` : "No edits kept.";
		throw new Error(`${(error as Error).message} ${status}`);
	} finally {
		for (const stage of staged) {
			if (!stage.recovery) rmSync(stage.directory, { recursive: true, force: true });
		}
	}
}
