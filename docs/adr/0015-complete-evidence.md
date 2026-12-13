# 0015 Require a complete execution on the delivered tree

Status: accepted (2026-12-13)

## Context

A worker could replace a package test script with a no-op. A selector could accept a passing
flag without a corresponding run of each check. A successful worktree could also be reported
as delivered when the primary checkout had changed.

## Decision

Bind checks to the compiled definition, record the inputs of recognized package scripts and
compare tree identities at command boundaries. Require one complete L2 result for the expected
mission, gate and candidate. Reconcile every visible and holdout run against that definition.
Reviewers can veto a candidate. Only executed checks provide positive evidence.

Require a changed tree and compare the application against the verified snapshot. If delivery
fails, record the risk, preserve the branch and report `unverified`. Reuse a checkpoint only
when the initial tree, goal, context and checks match and archived commits still exist.

## Alternatives considered

A pass ratio loses the identity of missing checks. A hash of the Git commit alone misses dirty
files. Trusting a model to describe the final diff leaves both problems unsolved.

## Consequences

Old results without the digest remain readable but cannot authorize a new delivery. Verification
cost grows with untracked files and repeated scans. Test changes may require a separate reviewed
change to the baseline. A digest identifies data. It provides no authentication of an untrusted
runner. See the [scope of these comparisons](../gate.md) and [regressions](../lab.md).
