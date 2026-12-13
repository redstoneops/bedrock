# 0018 Local access and project sandbox preferences

Status: accepted (2026-12-13)

## Context

People running Bedrock on a trusted checkout want their existing tools and network settings
without approving each invocation. Other projects need isolated commands and an interactive
decision on restricted operations. A worktree on its own only separates file changes.

## Decision

Default to the existing `yolo` policy with shell network enabled. Shell commands run with the
current account's permissions. Keep the built-in credential and gate rules, private auth paths,
output redaction, audit trail, independent verification and branch checks in place.

`--sandbox` selects the protected policy for this invocation. In Mission Control or Quick,
`/sandbox` and `/sandbox on` save the protected choice for the current project. `/sandbox off`
saves local access. `/sandbox status` reports the active policy without modifying it. Store
the preference outside the project in an owner-only file keyed by the canonical workspace
path. A damaged preference triggers a warning and a protected fallback.

The CLI never upgrades a restricted operation to an automatic approval merely because a
worker is autonomous. A protected tool call that requires approval must receive it from the
interactive session or be declined. The TUI labels the actual backend, including hosts on
which only policy rules are available. Switch between turns and rebuild Quick's tools on the
next prompt while keeping conversation history.

## Alternatives considered

A tracked configuration toggle could let a clone disable the user's protected preference.
A single global toggle would change the behavior of unrelated projects. Requiring a restart
would leave the active tool policy out of sync with the user's selection.

## Consequences

Local access is suitable for trusted tasks only. A local command can affect other files
accessible to the same account. Policy checks and text redaction do not provide process
isolation. Seatbelt and a configured container enforce different boundaries. Gate commands
and explicitly loaded extensions require trust independently of the worker's shell mode.
See [Integrity and security](../security.md) for the exact limits.
