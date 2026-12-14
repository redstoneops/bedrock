# 0025 Publish tested local releases through one symlink

Status: accepted (2026-12-13)

## Context

Existing macOS installs point `~/.local/bin/bedrock` directly into
`~/.local/share/bedrock/releases/<id>/packages/cli/bin/bedrock.js`. Updating
dependencies in that directory would interrupt the active CLI if a build failed.
A different program can also own the same command name.

## Decision

Build a Git commit in a fresh private release directory and check both the
compiled CLI and its executable launcher. Store the full commit and previous
release name in that directory. Recheck the installed link before publishing.
Create a new link exclusively on first install. For upgrades, rename a prepared
link over the managed one in the same directory. Rollback uses the same operation.

A local SQLite writer lock serializes installers and releases on process death.
The Node runtime supplies SQLite and consistent filesystem calls on macOS and
Linux. The shell wrapper reads a complete script before any child can start.

## Alternatives considered

- An in-place npm update modifies the live dependency tree before verification.
- Removing the old link first creates a gap in which no launcher is available.
- A separate file holding the rollback target would require a second publication
  step and could disagree with the launcher after a crash.

## Consequences

Each install keeps previous releases, increasing disk use. A hard stop before
publication can leave unused files. This scheme assumes a local filesystem with
SQLite locking and same-directory rename. A SHA records the chosen revision.
Administrators still decide which source to trust.
