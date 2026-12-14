# A spreadsheet import in a real terminal

Can a user hand Bedrock a small parser, leave the terminal alone and come back to
working code, useful tests and a response? This is one development task in
Portuguese. No project checks, Git repository or custom gate were present.
The independent checks lived outside the working folder.

## Replay

Build Bedrock with `npm ci && npm run build` from the repository root. Authenticate
with a provider before attempting a paid run. From the same root, in a 100 by 30
terminal, run the following in a disposable workspace. Inspect the generated
code before running it. The CLI can run local tools with your account's access.

```sh
root="$PWD"
bench="$root/evals/csv"
(cd "$bench" && shasum -a 256 -c SHA256SUMS)
project="$(mktemp -d)"
cp "$bench/fixtures/csv.mjs" "$project/"
(
  cd "$project" || exit 1
  export BEDROCK_SESSIONS_DIR="$PWD/.bedrock/sessions"
  export TMPDIR="$PWD/.bedrock/tmp"
  mkdir -p "$TMPDIR"
  "$root/packages/cli/bin/bedrock.js" --model deepseek/deepseek-flash \
    --max-usd 0.30 "$(cat "$bench/fixtures/csv.txt")"
)
```

Use the original prompt once. Do not fill in provider fallbacks or steer the
worker. Record whether it returns an answer. Exit the terminal UI and evaluate
the files even if the session was interrupted. The following commands use no
provider. The last command expects the generated test to be named `csv.test.mjs`.

```sh
node "$bench/fixtures/csv-judge.mjs" "$project"
(cd "$project" && node --test)
node "$bench/mutations.mjs" "$project"
```

The unmodified starter fails example 0. The external judge covers 15 fixed
examples and four 100-row round trips. Each of 12 behavioral mutations must
break that judge. Separately count how many the generated tests detect. The
control wrapper forwards the named parser and also exposes a default alias
because one test imported both. Direct test results above use the original
files. This measures sensitivity to a specific bug set. There is no claim of
general test coverage. Extra project files or dependencies can invalidate the
two-file mutation experiment.

## Five live trials

Node 26.15, macOS arm64, standard turn limits, DeepSeek Flash, fresh folders.
An automated terminal driver submitted the goal as an argument, captured the
screen and waited up to 900 seconds on a monotonic clock. The order below is
chronological. A was an earlier baseline at `877cd99`. Y used `87b8d9e`.
F used that same checkout with [the focused prompt](../open-coding/experiments/2026-12/turns/F.patch).
The task and external checks were frozen before the first call. We designed
the behavioral mutations after observing the solutions.

| Run | Returned | Turns | Tool calls | Tests passed | Mutants caught | Tokens | USD | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | yes | 64 | 81 | 47 | 12/12 | 40,981 | 0.018349 | 234.4 |
| Y1 | yes | 52 | 60 | 30 | 12/12 | 33,949 | 0.014877 | 200.9 |
| F1 | yes | 21 | 23 | 15 | 12/12 | 11,454 | 0.005145 | 71.5 |
| F2 | no | 28 | 31 | 13 | 12/12 | 15,176 | 0.006824 | interrupted |
| Y2 | yes | 41 | 47 | 21 | 12/12 | 24,279 | 0.010706 | 156.9 |

All five implementations passed the independent checks. All five generated
test suites passed when run directly. The host suspended and lost connectivity
during F2. No provider switch was authorized. The files survived but the user
did not receive a final answer. We retain that failure. Usage is the run's
reported usage, which can be incomplete after an interruption.

The shorter F1 run looks promising on tool count. The small sample,
interruption and service variability preclude a reliable speed estimate.
The mutation results are tied. Test count alone would suggest a difference
that these probes could not detect.
