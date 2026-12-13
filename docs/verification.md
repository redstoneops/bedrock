# Verification

Code: `packages/verify/src/stack.ts`, `selection.ts`.

| Layer | Class | What it does | Runs when |
| --- | --- | --- | --- |
| L0 | `StaticVerifier` | lint and typecheck checks only | always |
| L2 | `GateVerifier` | every check including holdout, invariants, diff monitor | the gate has checks |
| L3 | `RubricVerifier` | a model scores each rubric criterion 0–2; a blocker scored 0 fails the candidate | rubric exists and a model is configured |
| L4 | `RedTeamVerifier` | a fresh-context model looks for gamed checks; a `gamed` verdict is critical and blocks | `redTeam` on and a diff exists |

`verifyStack` runs the layers cheapest first and stops at the first failure. L1 (targeted tests) is the
worker's own `checks` tool; its runs are evidence, not verdicts.

Red team findings can block a pass but never create one. Malformed reviews cannot supply evidence. A blocking rubric criterion requires exactly one verified positive score.

A response for review is separate from a passing result. Open tasks record the worker's
response, changed paths and the latest observed exit for recognized standalone checks
such as `lake build` or `npm test` in the workspace root. A claimed result in the summary
does not create an observation. See [ADR 0021](adr/0021-open-tasks.md).

## Selection

`TournamentSelection` groups passing, integrity-clean candidates by normalized diff consensus: when a
judge model is available, it compares actual bounded diffs along with gate/rubric scores and consensus
counts; otherwise (or on judge failure) it ranks by gate pass ratio, rubric score, patch consensus, then
smaller diff. With one passing candidate there is nothing to judge.

## What can pass

A candidate must belong to the mission. Its L2 result must cover every declared check exactly once,
with the approved definition digest, expected tree, correct visibility and exit status. Empty gates,
manual checks without evidence, installation alone and checks known to pass on the base alone cannot
prove a fix. The selector repeats the evidence checks. `computeFinalState(results, { gate, treeHash })`
requires both expected values to return `passed`.

## After selection

The mission rechecks the candidate and the starting checkout before applying changes. A fresh temporary
Git index compares the whole resulting workspace to the verified commit. Concurrent edits, an unchanged
candidate or a failed delivery leave the mission `unverified`. When application fails, inspect the retained
branch in the proof. See [branch delivery](git.md) and [ADR 0015](adr/0015-complete-evidence.md).

## Workspaces without Git

Workers edit files in place. Both the visible checks and final verifier fingerprint the same project
tree. The proof counts changed files, including deleted and binary files. Line counts are limited to
small text files (64 KiB and 1,500 lines per file, up to 100,000 lines in each snapshot). A failed
mission in this mode can leave edits in the workspace. Automatic Git delivery requires worktrees.
