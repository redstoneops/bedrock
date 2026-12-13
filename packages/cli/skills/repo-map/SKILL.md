---
name: repo-map
description: Trace one behavior through an unfamiliar repository and identify its test boundary.
---

1. Read the repository instructions. Check `git status --short --branch` and preserve the user's edits.
2. Start at the requested behavior. Search for an exact CLI flag, route, error string or public symbol.
   Read the entry point, its caller and the code that owns the state. Use outlines before reading large files.
3. Find the closest integration test. Check the manifest, lockfile and CI for the command and runtime it needs.
   Run one focused baseline check. If blocked, record the missing prerequisite.
4. Record a small map with file paths and symbols, one observed input and output, the proposed edit boundary,
   and the command that will prove the change. Mark inferred links as hypotheses.
5. For an implementation task, use that map to make the first verified change. For an exploration task, stop here.
