# 0019 Expose missions and verification through a Node SDK

Status: accepted (2026-12-13)

## Context

An application can either run a Bedrock worker or bring its own agent loop. Both need
to decide whether the proposed changes passed the approved checks. Parsing terminal
output would couple applications to presentation and hide the evidence behind a verdict.

## Decision

Provide two entry points in `@bedrock/sdk`. `createBedrock` wraps the core mission,
controller and proof writer. `createVerifier` compiles a gate before an external agent
edits the workspace and uses the same gate runner and final-state computation.
The caller selects an explicit model or supplies a fresh AI instance per mission.
The SDK accepts the core's trusted extension objects and explicitly requested files.
It uses the shared local-access default. Applications can select `standard` or `strict`
worker permissions. Git delivery requires an explicit per-run choice from the caller
as described in [ADR 0020](0020-git-delivery.md).

## Alternatives considered

Wrapping the CLI as a subprocess adds a protocol for events, steering and cancellation.
Copying the verifier into a standalone package would create a second definition of
a passing result. The two entry points reuse the existing implementations.

## Consequences

Local applications can link the built workspace. The root build emits JavaScript and
declarations in dependency order. Development keeps the source condition from
[ADR 0003](0003-run-from-source.md). Distribution through a public registry is separate.
Local shell commands inherit host access. External harnesses manage their own isolation and keep private checks out of agent context.
The [SDK guide](../sdk.md) includes a reproducible offline comparison.
