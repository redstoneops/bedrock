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

For a batch, `edit` stages changes in private sibling directories, verifies
the original bytes again and replaces one file at a time. If a replacement
fails it restores earlier files in reverse order. A concurrent edit can prevent
restoration. In that case the error identifies the saved original for recovery.
Each rename is atomic. A process crash can still leave a partial batch.
This requires regular writable files with one link and directories that
support staging and hard links.

`edit` keeps the UTF-8 byte order mark at the start of a nonempty file and
preserves the original ending on each surviving row. Insertions use the
ending of their anchor. This follows the per-line approach in
[Codex's text file reader](https://github.com/openai/codex/blob/9596d6e4c133bab37753d10b1595fc7c8d772d38/codex-rs/apply-patch/src/text_file.rs).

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

If the exact text is missing, `code` can point to a similar row or flag
copied line numbers. It never applies a suggested match. Overlap errors
refer to the positions in your original `edits` array.

Use the LF line breaks shown by `read` even in files containing both LF and CRLF.
`code` maps matches back to the original text, preserves untouched
bytes and reuses local line endings when inserting new rows.

The mapping takes inspiration from [OpenCode's edit tool](https://github.com/anomalyco/opencode/blob/1477694554e563b48e05301831aadf330353119a/packages/core/src/tool/plugin/edit.ts)
and its handling of mixed line endings.

## Replacing a file

To replace an existing file, `write.content` must begin with the current
`¶path#TAG` header, a newline and the entire replacement body.
A header alone fails without changing the file. A header followed by one
newline and nothing else clears the file. Two newlines produce one blank row.
New files can use plain content without a header.

Use UTF-8 text. `read` rejects malformed bytes before generating a tag, and
`code`, `edit` and `write` reject incomplete Unicode characters before saving.

## Optional patch tools

Pass `edits: ["hashline", "patch", "str_replace"]` to `createTools` to include
the optional editors. For `apply_patch`, use one operation per file. Group
separate hunks in the same update. A move needs a new destination. The tool
checks all paths together, including both ends of a move.

Send one block between `*** Begin Patch` and `*** End Patch`. Each hunk
needs an addition or a deletion. A move with no edits can omit hunks.
Place `*** End of File` after the last row of a hunk to anchor it at the
end of the source. Prefix literal marker text with the context space.
The parser rejects malformed trailing operations before it executes any edit.

Supply enough unchanged context to identify one location. An `@@` anchor must
match a unique existing line after the preceding hunk. Matching tries exact
text, then ignores trailing whitespace, then leading whitespace too. If two
matches tie at the strongest available level, add context and retry.

Context lines retain their original spacing and line endings, even when the
patch uses looser whitespace. An update preserves the final newline convention.
Deleting every row leaves a zero-byte file.

`str_replace` requires one exact occurrence. Like `code`, it matches against the
LF view and preserves the stored endings outside the changed text.

`apply_patch` uses the same staging and recovery as `edit` for updates, moves,
creations and deletions. A successful move retains executable permissions.
After a failure it removes newly created files and directories only when safe.
