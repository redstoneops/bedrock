# 0020 Separate candidate verification from Git delivery

Status: accepted (2026-12-13)

## Context

A worker starts at a snapshot that can include pre-existing local edits. Pushing the worker
commit would also publish the snapshot and its history. A passing gate alone says nothing
about which branch received the change, whether a PR exists or whether it merged.

## Decision

For a nonempty verified change, use a new delivery branch from a protected starting checkout
and preserve an active feature branch. Require explicit options for a commit, publication
and requesting automatic merge. Rebuild only the mission delta from verified blobs on the
original HEAD in an isolated index. Stop on path overlap and compare the committed paths
and contents against the candidate before any push.

Push the delivery commit to its named branch on `origin` without force. Use `gh` to create
a PR and bind any auto-merge request to that exact commit. Record completed steps even if a
later one fails.

## Alternatives considered

Committing the entire working tree would absorb unrelated staged changes. Applying a partial
patch to a file already edited by the user could publish a version the verifier never saw.
Requiring a clean checkout would rule out unrelated local work.

## Consequences

Conflicting paths need human review. Existing feature branch history remains part of the PR.
GitHub controls approvals and merge timing. Tests use real temporary Git repositories and
mock both the push and GitHub CLI, leaving remote behavior to integration checks.
