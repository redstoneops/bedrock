---
name: test-first
description: Specify an observable behavior with a failing test, then prove the fix under the same conditions.
---

1. State one input, the expected output or side effect, and a neighboring case that must stay unchanged.
   Derive the expectation from the public contract or an independent reference.
2. Add a focused test in the project's usual suite. Drive the public boundary with fixed data and a stable clock.
   Keep existing checks and fixtures intact. Never change the gate or inspect hidden tests.
3. Run the new test before implementation. Check that it fails on the intended assertion. A broken import,
   missing dependency or empty test selection gives no evidence about the behavior.
4. Make the smallest general fix. Rerun the exact command. Then run the neighboring cases and the project gate.
5. Record the commands, observed failure, exit codes and remaining gaps. If the test already passed before
   your edit, investigate what differs from the reported failure before claiming a fix.
