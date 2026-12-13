# 0021 Return reviewable work from a folder with no checks

Status: accepted (2026-12-13)

## Context

A user asked Bedrock to investigate a conjecture and save progress in an empty folder.
The provider replied in prose when asked for a JSON test plan. The worker could write notes,
but Bedrock rejected its first four attempts to finish. A new Git repository also failed to
start a worktree until the first commit. A user launching from a subdirectory could receive
files at the root of the parent repository.

## Decision

When no checks apply, start one worker on the request immediately. Accept a normal answer or
a finish report for review. Record the paths that changed and the observed exits of common
check commands separately from the model's claims. The verification state stays `unverified`.

Use an isolated worktree at a committed Git root when configured. Elsewhere, operate in the
launch folder and compare file fingerprints there. Preserve interrupted work for manual
recovery. A review draft can reach the local checkout after the usual integrity and workspace
comparisons. Only a verified winner can enter the publication path.

## Alternatives considered

Requiring generated checks would keep an unrelated JSON exchange on the critical path.
Calling an empty gate a pass would allow unverified work into automation. Switching every
open task to Quick mode would lose the mission report and isolated edits.

## Consequences

Interactive and plain output can return a useful answer with exit code 0. Automation should
use `--json` or `--strict-gate`. An explicit check, a detected suite, lab evaluation or a delivery
request retains the verification requirement. A successful local command alone cannot establish
the truth of an arbitrary claim, including a mathematical theorem.
