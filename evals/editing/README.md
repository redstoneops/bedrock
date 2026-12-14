# Editing at the CLI boundary

Run the real CLI with fixed model actions. Each attempt starts in a fresh
directory with its own project, home, session store and command sequence.
There is no remote model or API charge. The driver prints a JSON report,
returns nonzero on any failure and removes its temporary files.

```sh
npm run build -- cli
node evals/editing/replay.mjs
node evals/editing/replay.mjs /path/to/another/bedrock/packages/cli/dist/main.js
```

The driver checks exact bytes, project file names, tool statuses in order,
the process exit code and, in three cases, the diagnostic needed for repair.
The expected retry is one rejection followed by one success. Test cases
include repeated code, stale tags, malformed operations, an omitted body,
mixed LF and CRLF, a byte order mark, non-ASCII text and a read-only file
late in a batch. The read-only case uses POSIX permissions and should be
run as an ordinary user.

## Development comparison

These are targeted regressions selected from observed failures. Each revision
ran once on the same macOS host with Node 26.15. This measures deterministic
tool behavior and visible feedback given known requests. It cannot measure
whether a model would issue the right requests on a new task.

| Compiled CLI | Exact content | All criteria | Median startup plus task |
| --- | ---: | ---: | ---: |
| 7750d84 | 10/25 | 7/25 | 468 ms |
| bf20ab2 | 25/25 | 25/25 | 479 ms |

The later run took 11 ms longer at the median. Repeating with different
system load changes timings. No timing threshold affects the result.
