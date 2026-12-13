# Bedrock SWE

Three small projects for comparing harness revisions with the same agent. Each has a failing
example, an explicit public contract and an extra evaluator. The workloads use Node built-ins.
They are public regression cases. They cannot establish general superiority over another agent.

Run the search split before and after changing **one** harness setting. Keep the provider,
model, caps, command line and starting state fixed. Set `--model provider/model` explicitly
when comparing providers. The CLI creates a fresh repository for each attempt.

```sh
bedrock lab run evals/bedrock-swe/suite.json --tags search --attempts 1 --parallel 1 --max-attempts 1 --turns 20 --no-web --no-advisor --no-red-team
```

| Task | Contract | Split |
| --- | --- | --- |
| `ndjson-stream` | Incremental UTF-8 decoding and physical line numbers | search |
| `release-plan` | Publication ordering, library errors and CLI streams | search |
| `async-pool` | Bounded concurrency, error propagation and result order | promotion |

Use `--tags streaming` or `--tags cli` for a single search case. Freeze the winning
configuration before replacing `--tags search` with `--tags promotion`. Running unfiltered
uses every task. Once promotion data informs another change, treat it as development data.

## Validate the graders without a provider

```sh
npm test -- packages/lab/test/swe.test.ts
```

This checks each fixture against three implementations on separate copies. The original
must fail both commands. A plausible narrow change must pass only the example. A general
implementation must pass both. The control implementations live outside the worker's
checkout. The grader exercises behavior rather than requiring a particular algorithm.
The async case controls completion order with promises. A timeout catches deadlock.

The grader design follows the outcome checks in
[Anthropic's agent evaluation guide](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)
and the distinction between narrow and underspecified cases in
[OpenAI's SWE-bench audit](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/).
The examples are original. The local runner separates evaluation files from the worker
checkout, but both processes share a host.
