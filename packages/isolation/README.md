# @bedrock/isolation

Git worktrees, isolated copies, checkpoints and rewind.

Part of [Bedrock](../../README.md). See [docs/architecture.md](../../docs/architecture.md).

## Comparing a checkout with a commit

`workspaceMatchesCommit(repo, commit)` rebuilds the project tree in a temporary Git index and
compares its tree ID with the commit's tree ID. Use it to check the primary checkout against
the starting snapshot before applying a patch, then against the winning commit afterwards.
An unreadable tree, unresolved commit or Git error returns `false`.

The comparison includes tracked files, deletions, new non-ignored files, executable bits and
symlink targets. Git's content filters and ignore rules apply. Root `.bedrock/` state stays
outside the snapshot. HEAD and the user's staged changes stay intact. Git can write objects
to its local object store while rebuilding the tree.

## Capturing the candidate

`commitAll` stages the worker's edits and unstages shared dependency paths, including nested
`node_modules` links. It raises an error on a failed Git operation or a mismatch between the
tracked files and the candidate commit. Missing revisions and failed diff commands also raise
errors during review. `applyCandidate` reports these as a failed application.

The review sees a text rendering of the patch. Delivery pipes Git's original binary patch
bytes directly to `git apply` and reads NUL-separated filenames, preserving trailing spaces,
line endings and non-UTF8 file contents.

## Delivering a verified change

Call `prepareDeliveryBranch(repo, missionId)` immediately before applying a nonempty verified
change. After application, `deliverMission` can commit the mission's paths on request.
It returns the commit, push status and PR URL as those steps succeed. See
[Git delivery](../../docs/git.md) for the command-line options and how prior edits are handled.
