// Delivery is a separate, opt-in step after the mission has verified and applied its candidate.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceMatchesCommit } from "./snapshot.ts";

export interface DeliveryBranch {
	branch: string;
	base: string;
	created: boolean;
	head: string;
}

export interface DeliveryOptions {
	repo: string;
	branch: DeliveryBranch;
	baseCommit: string;
	winnerCommit: string;
	/** Private mission context. Never copy the prompt to Git or GitHub. */
	goal?: string;
	pullRequest?: boolean;
	autoMerge?: boolean;
}

export interface DeliveryResult {
	ok: boolean;
	detail: string;
	commit?: string;
	pushed?: boolean;
	prUrl?: string;
	autoMerge?: boolean;
}

interface CommandOptions {
	index?: string;
	input?: string;
	optionalRef?: boolean;
}

function run(repo: string, command: "git" | "gh", args: string[], options: CommandOptions = {}): string {
	const result = spawnSync(command, args, {
		cwd: repo,
		input: options.input,
		timeout: 120_000,
		maxBuffer: 64 * 1024 * 1024,
		env: {
			...process.env,
			...(options.index ? { GIT_INDEX_FILE: options.index } : {}),
			GIT_TERMINAL_PROMPT: "0",
			GH_PROMPT_DISABLED: "1",
		},
	});
	if (options.optionalRef && result.status === 1 && !result.error) return "";
	// Transport output can include private remote URLs. Report the operation, never its raw stderr.
	if (result.error || result.status !== 0) {
		const operation = command === "gh" ? args.slice(0, 2).join(" ") : args.find((arg) => !arg.startsWith("-"));
		throw new Error(`${command} ${operation} failed (${result.error?.name ?? result.status ?? "interrupted"})`);
	}
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
}

const currentBranch = (repo: string) => run(repo, "git", ["branch", "--show-current"]).trim();
const head = (repo: string) => run(repo, "git", ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
const tree = (repo: string, commit: string) =>
	run(repo, "git", ["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`]).trim();
const originBase = (repo: string) =>
	run(repo, "git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { optionalRef: true })
		.trim()
		.replace(/^refs\/remotes\/origin\//, "");
const protectedBranch = (name: string, base: string) => !name || name === "main" || name === "master" || name === base;

/** Call only when a nonempty candidate is ready to apply. Never reset an existing branch. */
export function prepareDeliveryBranch(repo: string, missionId: string, branchName?: string): DeliveryBranch {
	const current = currentBranch(repo);
	const start = head(repo);
	const remoteBase = originBase(repo);
	if (!protectedBranch(current, remoteBase)) return { branch: current, base: remoteBase, created: false, head: start };
	const branch = branchName ?? `bedrock/${missionId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
	if (protectedBranch(branch, remoteBase) || branch.startsWith("-") || branch.startsWith("@{"))
		throw new Error("choose a new feature branch for delivery");
	run(repo, "git", ["check-ref-format", "--branch", branch]);
	run(repo, "git", ["switch", "--quiet", "-c", branch]);
	if (currentBranch(repo) !== branch || head(repo) !== start)
		throw new Error("the checkout changed during branch creation");
	return { branch, base: current || remoteBase, created: true, head: start };
}

function paths(repo: string, revisions: string[], index?: string): string[] {
	return run(repo, "git", ["diff", "--no-renames", "--name-only", "-z", ...revisions, "--"], { index })
		.split("\0")
		.filter(Boolean);
}

function assertBranch(repo: string, branch: DeliveryBranch) {
	if (
		protectedBranch(branch.branch, originBase(repo)) ||
		currentBranch(repo) !== branch.branch ||
		head(repo) !== branch.head
	)
		throw new Error("delivery requires the original feature branch and starting commit");
}

function stagePaths(repo: string, source: string, files: Set<string>, index?: string) {
	run(
		repo,
		"git",
		[
			"--literal-pathspecs",
			"restore",
			"--staged",
			`--source=${source}`,
			"--pathspec-from-file=-",
			"--pathspec-file-nul",
		],
		{
			input: `${[...files].join("\0")}\0`,
			index,
		},
	);
}

function commitChanges(options: DeliveryOptions, files: Set<string>, title: string): string {
	const { repo, branch, baseCommit, winnerCommit } = options;
	const overlaps = (changed: string[]) => changed.some((name) => files.has(name));
	if (overlaps(paths(repo, [branch.head, baseCommit])) || overlaps(paths(repo, ["--cached", branch.head])))
		throw new Error("a mission path contains prior edits or staged changes, leaving the checkout for review");
	const scratch = mkdtempSync(join(tmpdir(), "bedrock-delivery-"));
	const index = join(scratch, "index");
	try {
		// Use the verified Git blobs, keeping unrelated staged and untracked work out of the commit.
		run(repo, "git", ["read-tree", branch.head], { index });
		stagePaths(repo, winnerCommit, files, index);
		const staged = paths(repo, ["--cached", branch.head], index);
		if (staged.length !== files.size || staged.some((name) => !files.has(name)))
			throw new Error("the staged paths differ from the verified change");
		assertBranch(repo, branch);
		run(repo, "git", ["commit", "--quiet", "-m", title], { index });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return head(repo);
}

function publish(options: DeliveryOptions, result: DeliveryResult, commit: string, title: string) {
	const { repo, branch } = options;
	const url = run(repo, "git", ["remote", "get-url", "--push", "--all", "origin"]).trim();
	const target =
		/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
			url,
		)?.[1];
	if (!target) throw new Error("a single github.com origin is required for pull requests");
	const settings = JSON.parse(
		run(repo, "gh", [
			"repo",
			"view",
			target,
			"--json",
			"defaultBranchRef,squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed",
		]),
	) as {
		defaultBranchRef?: { name: string };
		squashMergeAllowed?: boolean;
		rebaseMergeAllowed?: boolean;
		mergeCommitAllowed?: boolean;
	};
	const base = settings.defaultBranchRef?.name;
	if (!base || protectedBranch(branch.branch, base))
		throw new Error("could not confirm a distinct GitHub base branch");
	run(repo, "git", ["push", "origin", `${commit}:refs/heads/${branch.branch}`]);
	result.pushed = true;
	const output = run(repo, "gh", [
		"pr",
		"create",
		"--repo",
		target,
		"--base",
		base,
		"--head",
		branch.branch,
		"--title",
		title,
		"--body",
		`Bedrock applied the verified mission change in \`${commit}\`.`,
	]).trim();
	const pr = output.split("\n").at(-1) ?? "";
	if (!pr.toLowerCase().startsWith(`https://github.com/${target.toLowerCase()}/pull/`) || !/\/pull\/\d+$/.test(pr))
		throw new Error("gh did not return a pull request URL for the selected repository");
	result.prUrl = pr;
	if (options.autoMerge) {
		const method = settings.squashMergeAllowed
			? "--squash"
			: settings.mergeCommitAllowed
				? "--merge"
				: settings.rebaseMergeAllowed
					? "--rebase"
					: undefined;
		if (!method) throw new Error("the repository has no supported merge method");
		run(repo, "gh", ["pr", "merge", pr, "--auto", method, "--match-head-commit", commit]);
		result.autoMerge = true;
	}
}

/** Commit only a verified, applied mission. Publication and automatic merge require explicit options. */
export function deliverMission(options: DeliveryOptions): DeliveryResult {
	const { repo, branch, baseCommit, winnerCommit } = options;
	const result: DeliveryResult = { ok: false, detail: "" };
	try {
		if (options.autoMerge && !options.pullRequest) throw new Error("auto-merge requires a pull request");
		assertBranch(repo, branch);
		if (!workspaceMatchesCommit(repo, winnerCommit)) throw new Error("checkout differs from the verified candidate");
		const files = new Set(paths(repo, [baseCommit, winnerCommit]));
		if (files.size === 0) return { ok: true, detail: "no changes to deliver" };
		const title = `chore: apply verified Bedrock change to ${files.size} file${files.size === 1 ? "" : "s"}`;
		const commit = commitChanges(options, files, title);
		result.commit = commit;
		const changed = paths(repo, [branch.head, commit]);
		if (
			changed.length !== files.size ||
			changed.some((name) => !files.has(name)) ||
			paths(repo, [commit, winnerCommit]).some((name) => files.has(name)) ||
			paths(repo, ["--cached", branch.head]).some((name) => files.has(name)) ||
			currentBranch(repo) !== branch.branch ||
			!workspaceMatchesCommit(repo, winnerCommit)
		)
			throw new Error("post-commit verification failed, inspect the local branch");
		stagePaths(repo, commit, files);
		// The verified snapshot can include local dependencies excluded from the mission's commit.
		if (tree(repo, commit) !== tree(repo, winnerCommit)) {
			const detail = "only the full workspace was verified. Recheck the local commit in a clean checkout.";
			if (options.pullRequest) throw new Error(`publication blocked because ${detail}`);
			result.detail = detail;
		} else if (options.pullRequest) publish(options, result, commit, title);
		result.ok = true;
	} catch (error) {
		result.detail = (error as Error).message;
	}
	result.detail = [
		result.commit && `committed ${result.commit.slice(0, 12)} on ${branch.branch}`,
		result.pushed && !result.prUrl && "pushed to origin",
		result.prUrl,
		result.autoMerge && "auto-merge requested",
		result.detail,
	]
		.filter(Boolean)
		.join(" · ");
	return result;
}
