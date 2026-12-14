# 0027. Refresh agent tools before each request

Accepted on 2026-12-13

## Context

A worker that discovers a repeated transformation should be able to name it,
test an example and call it again without restarting. The agent loop takes a
snapshot of its tools when the user submits a prompt.

## Decision

Refresh both executable tools and model declarations at every request boundary.
Keep session definitions with their archive and read project manifests as data.
Run each JavaScript body in a fresh QuickJS worker. Project notes are guidance
at user priority. Registration cannot add checks, replace built-ins or observe
host events.

## Alternatives considered

Loading generated modules in the host would grant them access to the application.
A generic evaluator alone would require repeating source and input on every call.
Explicit host modules remain available to users who need reviewed event hooks.

## Consequences

Each call pays worker startup time. Manifests add per-request reads and declarations
use context space. There is no direct I/O from live code. Tools that require access
to files or commands still use the harness's existing permission checks. The registry
is shared within a mission. Project manifests persist independently of the verdict.
