---
name: pr-review
description: Review a pull request against its base and report concrete regressions with reproducible evidence.
---

1. Confirm the proposed head and target branch. Inspect `git diff --stat <base>...HEAD` and the full diff.
   If the task covers local edits, include staged, unstaged and relevant untracked files separately.
2. Trace each changed contract into callers and tests. Check error handling, compatibility with saved data,
   cancellation and repeated operations where relevant. Look for assertions removed or skipped by the change.
3. Try a small input that exercises the highest-risk change. Compare the same check on base and head when
   possible. Separate pre-existing failures from regressions.
4. Lead with findings ordered by impact. For each, cite a changed file and line, triggering input, observed
   consequence and a minimal regression check. Label untested concerns and list checks that could not run.
5. Keep review read-only unless asked to fix. Leave approval to an independent reviewer. If no actionable
   findings remain, say which paths you verified and which remain untested.
