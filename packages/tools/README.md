# @bedrock/tools

Agent tools: hashline edits, apply_patch, read, write, grep, find, bash, todo, ask.

Part of [Bedrock](../../README.md). See [docs/architecture.md](../../docs/architecture.md).

## Editing by line number

`edit` accepts an optional `reason` alongside `patch`. Send one patch string
containing all file sections, each with its own `¶path#TAG` header. A reason
does not override the tag check.

## Editing repeated text

Read the file first and pass its tag to `code`. When the same expression appears
in two handlers, the error lists up to six matching start lines. Set `line` to
select an occurrence using the original 1-based line numbers.

```json
{"path":"route.mjs","reason":"Change only the submit fallback","tag":"A3F1",
 "edits":[{"old":"return value ?? 0","new":"return value ?? 1","line":5}]}
```

The example tag stands in for the tag from `read`. A multiline match can extend
past the selected row. If several matches start on that row, include surrounding
text. All edits in a batch refer to the same original file.
