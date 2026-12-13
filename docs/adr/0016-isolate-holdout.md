# 0016 Keep the lab evaluator out of the mission checkout

Status: accepted (2026-12-13)

## Context

[ADR 0008](0008-independent-holdout-evaluator.md) reserves benchmark checks for an independent
evaluator. The lab withheld the commands but copied the entire fixture into the initial commit.
For `range-off-by-one`, that gave every worker the extra inputs in `holdout.js`.

## Decision

For local fixtures, reserve the root `holdout.js` for evaluation. Read it into memory before
setup and exclude it and the fixture's root `.git` from the copy. After the mission, create
the script exclusively in the final workspace, run the evaluator and remove the script. A
path collision fails evaluation. Empty command lists and blank commands provide no evidence
and fail too.

## Alternatives considered

Deleting the file after the initial commit leaves it in Git history. Running it directly
from the source fixture resolves `require("./range.js")` against the starting implementation.

## Consequences

Bundled fixtures retain their layout. The scripted range tests cover the visible worktree,
Git history, path conflicts, a general fix and a fix that only handles the visible input.
Other filenames remain visible. This convention separates checkout contents only. The local
runner and the code it evaluates still share a host. Use a separate execution environment
when evaluation material must remain confidential.
