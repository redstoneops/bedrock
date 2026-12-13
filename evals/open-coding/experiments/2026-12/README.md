# Can an open task get to the edit sooner?

We saw a worker spend more than half a short session on tool calls before its
first successful edit. It eventually wrote two files and passed an independent
check, yet never returned an answer. We tested whether a shorter instruction
for work without a configured gate would leave room for review and a response.

## Results from the local CLI

We requested `deepseek/deepseek-flash` on Node 26.15, macOS arm64, with one
attempt, 20 turns and a USD 0.30 budget in a new non-Git folder. Each column
covers three repetitions of the UTC task and three of the explicit queue task.
Only the prompt changed between A and D. The first pair per task came from the
pilot. We interleaved two further pairs per task, reversing order on repetition.

| Observation | A, initial | D, compact |
| --- | ---: | ---: |
| All independent examples passed | 6/6 | 6/6 |
| Worker tests passed on rerun | 4/6 | 6/6 |
| Worker returned a response | 0/6 | 3/6 |
| All three conditions | 0/6 | 3/6 |
| Median completed tool calls before first successful edit | 11 | 6 |
| Median recorded tokens | 11,361 | 10,685 |
| Median recorded seconds | 148.1 | 93.6 |
| Total recorded USD estimate | 0.030520 | 0.028698 |

The original and compact instructions tied on the independent examples. Three
compact runs still ended without a response. The change is worth trying in
ordinary sessions. It has not established better coding accuracy. A recorded
response is not a judgment of its correctness, usefulness or language.

## What went wrong

- B changed skill and ledger instructions alone. It reduced setup on the early
  examples, but the first retry on the queue left tests with a syntax error.
- C added remaining-turn reminders alone. It sometimes returned an answer with
  failing worker tests or a failed independent example. We did not adopt it on
  the strength of the answer count.
- The original queue wording was ambiguous about duplicate output positions.
  We preserved the same judges and clarified the prompt before the paired trial.
  Results for `queue-first` remain separate.
- E mixed a focused prompt and reminders with a newer tools build. Its UTC run
  passed its own tests yet counted February 30 as March 1. The comparison cannot
  isolate the effect of a single change.
- Two initial B requests were interrupted by DNS errors. Both attempted a switch
  to Pro. We record that here and exclude those runs from model comparisons.
  One E run overlapped a host pause. One A queue run includes a 120-second
  timeout. The machine was shared. Treat wall time as descriptive only.

These are public, reused development tasks with a small number of observations.
Provider sampling was not seeded. Historical logs identify the requested model
and switches, not the exact backend revision or invoiced cost. The totals use
the harness counters. The analysis includes the pilot in which we chose D.

## Reproduce

Run `node evals/open-coding/experiments/2026-12/summary.mjs` to recompute the
table from [the redacted trial rows](trials.json). Each row records the prompt
and evaluator digest, the number of completed tools before the first successful
file edit, tool errors, turns and proof counters. The first shell exit was not
retained and is null. Rows in `exploratory` are outside the table.

Use the [field runner](../../README.md) from this checkout with a CLI built in
a **separate clone** at [877cd99](https://github.com/redstoneops/bedrock/commit/877cd99).
Leave that clone unchanged for A. Apply one of [B](B.patch), [C](C.patch) or
[D](D.patch) using `git apply --unidiff-zero PATH` before building its variant.
[E](E.patch) targets [3b427f2](https://github.com/redstoneops/bedrock/commit/3b427f2).
These patches record the exact experiments, including limitations. Production
instructions must also preserve constraints, prior notes and custom worker briefs.

The design draws on the [SWE-agent interface study](https://arxiv.org/abs/2405.15793),
the [discussion of end-state grading](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents),
the [long-running agent article](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
and the [abstract on budget-aware tool use](https://arxiv.org/abs/2511.17006).
Those sources suggested hypotheses. The numbers above are local measurements.
