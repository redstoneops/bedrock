# @bedrock/tools

Agent tools: hashline edits, apply_patch, read, write, grep, find, bash, todo, ask.

Part of [Bedrock](../../README.md). See [docs/architecture.md](../../docs/architecture.md).

## Editing by line number

`edit` accepts an optional `reason` alongside `patch`. Send one patch string
containing all file sections, each with its own `¶path#TAG` header. A reason
does not override the tag check.

Use `PUT 12.=14` followed by unnumbered text to replace lines 12 through 14.
To delete that range use `CUT 12*=14*` with no body. An invalid directive
rejects the whole batch and identifies the offending patch row. For literal
text that looks like an edit directive, use `code`.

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

## Replacing a file

To replace an existing file, `write.content` must begin with the current
`¶path#TAG` header, a newline and the entire replacement body.
A header alone fails without changing the file. A header followed by one
newline and nothing else clears the file. Two newlines produce one blank row.
New files can use plain content without a header.
