# 0022 Save lab verdicts before reporting progress

Status: accepted (2026-12-13)

## Context

Killing a two-task run after the first reported holdout lost both the run ID and
the verdict. Starting it again invoked the first evaluator twice. Retrying a
completed failure can also turn an ordinary repeat into an unreported best-of-two.

## Decision

Reserve one local directory per run and hold a separate SQLite
[writer transaction](https://www.sqlite.org/lang_transaction.html) for its lifetime.
The OS releases the lock after a process dies. Write each trial to a flushed
temporary file, then rename it into its ordinal slot before calling the observer.
Bind checksums to the run, inputs and slot. Recover independent verdicts, including
failures. Publish the attempt log and then `run.json` only after validating the
full plan.

## Alternatives considered

- A PID file survives a crash and a PID can be reused.
- One long transaction covering both the lease and results discards all progress
  on rollback.
- Skipping whole tasks can drop individual repeats, changing the denominator.
  [Inspect](https://inspect.aisi.org.uk/handling-errors.html) also recovers
  individual samples.

## Consequences

A run needs a local filesystem with SQLite locking and same-directory rename.
A crash before the rename can repeat work and incur charges. Checksums detect
accidental edits. Anyone able to rewrite the data can replace the checksums too.
Revisit the protocol before adding distributed workers or network storage.
