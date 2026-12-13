---
name: debug-regression
description: Reproduce a regression, isolate its cause and preserve the evidence for a later attempt.
---

1. Reproduce the report with a small fixture. Record the revision, runtime, seed, command, expected result,
   actual result and exit code. For intermittent failures, count failures over a fixed number of trials.
2. Trace the input to the first incorrect intermediate value. Inspect recent changes to that path with
   `git log -p -- <path>`. Compare with a known good revision in a separate checkout when one is available.
3. Pick two plausible causes. Run a check that predicts different outcomes for them, varying one factor.
   Keep a short ledger of observations, rejected hypotheses and the next experiment so work can resume.
4. Add a regression test at the boundary where the behavior is visible. Fix the cause, remove temporary
   diagnostics and repeat the baseline command under the same conditions. Run the relevant wider suite.
5. Report both observations, including trial counts for flaky failures. State any remaining uncertainty.
