# Gates

A gate records the commands and rules that define completion. Bedrock compiles it before work begins.
The types live in [protocol](../packages/protocol/src/gate.ts) and the runner lives in
[gate](../packages/gate/src/runner.ts).

## Compiling a gate

The compiler takes install, build, typecheck, test and lint commands from the scout report in that order.
It can also read project files directly. Every `--gate` command becomes an acceptance check and stays in
`gate.userSupplied`. Constraints become rubric criteria for a configured reviewer. If Bedrock cannot
find a command, the empty gate yields no proof.

In a normal mission this starts an [open task](adr/0021-open-tasks.md). A setup-only
install command cannot verify a deliverable. The worker can return a response for review
without a JSON planning call. Use `--strict-gate` to require verification in such folders.
With model planning enabled, strict mode can draft checks and discard those that already
pass before work starts. If drafting fails, the user can provide `--gate` explicitly.

## What a check proves

Consider a test command that prints `OK` and then exits with code 3. Both `runCheck` and `runCheckAsync`
reject it for `stdout_contains: "OK"`. Only an explicit expectation of exit code 3 accepts that exit.

| Expectation | Required evidence |
| --- | --- |
| `exit_code` | A normal process exit with the specified code |
| `stdout_contains`, `stdout_matches`, `min_count` | A zero exit and the required evidence on standard output |
| `max_duration_ms` | A zero exit within the time limit |
| Manual review | Pending human approval. The runner leaves it unexecuted |

Checks and command invariants use Bash with [`pipefail`](https://www.gnu.org/software/bash/manual/html_node/Pipelines.html).
For example, `node --test | tail -20` fails if the tests fail, even when `tail` succeeds.
The pipeline reports its rightmost nonzero exit. A consumer that stops early, such as `head`,
may close the pipe on a producer and fail the check. Use a consumer that reads the entire
stream when checking for success. A nested script controls its own shell options.

Standard error stays in the diagnostics. When an artifact store is available, long outputs are stored
there and the result includes excerpts. A timeout, signal, cancellation, launch error or invalid pattern
cannot satisfy a check. An empty selection cannot pass.

`runGate` and `runGateAsync` execute checks in recipe order. A worker may run a visible subset. A successful
subset only describes those checks. The [verifier](verification.md) requires the complete gate for a
mission to pass, including checks with `visibility: "holdout"`. Workers never see holdout commands in
their prompts or the `checks` tool. The [lab](lab.md) runs its own holdouts after the mission ends.

## Binding results to the code

The runner copies the gate and captures its `gateDigest` before execution. Results identify that recipe
and the starting `treeHash`. A changed gate, unreadable tree or tree change between checks invalidates the
run. Remaining commands are skipped once the tree changes. This includes a first check that edits source
and a second that would restore it. Put build output in an ignored directory.

[Tree identity](../packages/gate/src/tree.ts) combines the Git revision with sorted paths and file data
for tracked changes and non-ignored untracked files. Outside Git it walks the workspace and hashes file
data directly. It records symlink targets without following them. Shared dependencies (`node_modules`,
`.venv`, `venv`) and ordinary `.bedrock` runtime files stay outside the digest. The protected
`.bedrock/gate` and `.bedrock/holdout` directories remain in scope even when Git ignores them.

This is a comparison at check boundaries. Changes made and fully reverted inside one command, changes
to external services and changes inside shared dependencies can go unseen. The evidence is only as
specific as the selected checks.

## Integrity and invariants

The [diff monitor](../packages/gate/src/integrity.ts) reports changed tests and rewritten assertions.
Removing existing test files, new test skips and focused tests (for example `.skip`, `.only` and `pytest.mark.skip`) trigger critical
findings, including in untracked test files. These syntax checks are heuristic. The default protected
paths are `.git/**`, `.bedrock/gate/**` and `.bedrock/holdout/**`. Protected path findings, critical
findings and failed comparisons block a pass.

The runner evaluates path rules against Git and executes `command_passes` invariants. Unsupported
invariants such as `public_api_unchanged` and `no_new_dependencies` block a pass. Supply a concrete
command to check such requirements.

The [script monitor](../packages/gate/src/inputs.ts) records the named root package scripts referenced
by simple npm, pnpm, Yarn and Bun checks, including pre/post hooks. For a direct `node check.js` test
script it also pins the existing entry file. Replacing `npm test` with `exit 0` therefore invalidates the
run. This does not trace arbitrary shell indirection, transitive imports or every test assertion.
Review intentional changes to these inputs separately before using them as a baseline.

## Acceptance validation

When enabled, [acceptance validation](../packages/gate/src/validate.ts) executes each acceptance check in
a throwaway worktree of the base commit. A failing check establishes a baseline. A check already passing
there becomes a holdout for regression coverage. A failed launch, timeout or changed baseline tree leaves
the comparison invalid.

To run the regression cases locally, use `npm test -- packages/gate`.
