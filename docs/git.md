# Git delivery

Run the CLI at a Git root with a first commit for worktree isolation and publication.
In a subdirectory, a new repository without a commit or a folder without Git, Bedrock uses
one worker directly in the selected folder. Its edits are visible immediately and survive a
cancellation. Delivery flags require the committed Git root.

A worktree mission inspects its candidate before applying the patch. When no checks are
configured, an [open task](adr/0021-open-tasks.md) can return a draft for local review.
Delivery flags require a verified result. If a worker stops before inspection, a dirty
checkout stays on disk and its recovery path appears in the report.

Before applying changes, Bedrock checks the primary checkout against the original snapshot, including non-ignored untracked
files. A snapshot keeps versioned `.bedrock/CONTEXT.md` and `.bedrock/skills/` files, including
local edits to tracked files. New files under `.bedrock/` stay out of snapshots and candidate
commits so runtime state stays local. If the checkout changed during the mission, Bedrock leaves
it alone and reports the candidate branch for inspection.

For a nonempty patch on `main`, `master`, the locally known default branch
(`origin/HEAD`) or a detached HEAD, Bedrock creates and switches to `bedrock/<mission-id>`.
An existing feature branch stays active. Branch name collisions stop delivery.
The original branch stays at its starting commit.

## Choose a delivery step

Run from the project root with a configured model. Replace the example goal and check
with the task you want to verify.

```sh
bedrock run --goal "Fix the range endpoint" --gate "npm test"
```

| Option | After a verified patch reaches the checkout |
| --- | --- |
| No delivery flags | Leave the changes available for local review. |
| `--commit` | Commit only the mission's changes on the delivery branch. |
| `--pr` | Commit, push that branch to `origin` and open a pull request using `gh`. |
| `--pr --auto-merge` | Also ask GitHub to merge the PR when its requirements allow it. |

For publication, use a single GitHub.com push URL on `origin` and sign in to GitHub CLI.
The PR targets GitHub's default branch. An existing feature branch carries its previous
commits into the push and PR. Check that history before requesting publication.
The generated title and body omit the mission prompt.

Auto-merge uses `gh pr merge --auto --match-head-commit` with the delivery commit.
Bedrock chooses a supported merge method, preferring squash, then merge, then rebase.
GitHub controls required reviews, checks and merge queues. Bedrock never approves its
own PR or invokes an administrator override. A successful request can leave a PR pending.

## Existing changes and errors

Bedrock constructs the delivery commit from the starting HEAD and the verified files changed
by the mission. A temporary index keeps unrelated edits and staged files out of the commit.
Overlapping prior edits or staged changes on a mission path stop automatic delivery for manual
review. Bedrock compares the complete Git tree of the delivery commit with the verified candidate.
For example, a test can pass only because an untracked module exists locally. If these trees
differ, `--commit` records that only the full workspace was verified. With `--pr`, Bedrock
keeps the local commit for review and blocks publication before any push, PR or auto-merge
request. Verify the commit in a clean checkout before publishing.

If a requested delivery step fails, the mission reports `unverified`. Check `proof.delivery`
in the mission record before retrying. Earlier steps may already have succeeded. A failed
auto-merge request can leave an open PR, and a failed PR creation can leave a pushed branch.

[ADR 0020](adr/0020-git-delivery.md) records the decision.
