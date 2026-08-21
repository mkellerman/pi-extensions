# @mkellerman/pi-rewind

Adds a Claude-Code-style `/rewind` flow to Pi without Git snapshots or external dependencies.

```bash
pi install ./packages/rewind
```

## What it does

For each user prompt, the extension captures each file's bytes and Unix mode immediately before the first **successful built-in `edit` or `write` mutation**. Persisted sessions store the newest 100 prompt checkpoints in an atomic sidecar next to the session file; in-memory sessions use Pi custom entries as a fallback. A corrupt sidecar produces a warning and falls back to conversation-only rewind (or legacy custom entries when present). A file created by a tracked tool is restored by deleting it.

`/rewind` lists prompts newest-first, then offers (when applicable):

1. Restore code and conversation
2. Restore conversation
3. Restore code
4. Summarize from here
5. Summarize up to here
6. Never mind

Code restoration requires confirmation and is transactional: all targets are validated before mutation and partial failures restore current preimages. Conversation restoration forks immediately before the selected prompt, so Pi puts that prompt back in the editor. If a combined code/conversation fork is cancelled or fails, the extension rolls the files back to their pre-command state.

After `/new`, resume, or fork, the prior session is offered first in `/rewind` when Pi supplies its path.

## Scope and safety

- Tracks only Pi's direct built-in `edit` and `write` tools.
- Does **not** track `bash`, custom or external tools, subagents, or changes made outside those built-ins.
- Failed tool calls do not create tracked changes.
- Checkpoint and restore paths must remain inside the session cwd. Every existing ancestor is checked with `lstat`; symlink ancestors, symlink targets, files with multiple hardlinks, and non-regular files are refused.
- Uses no Git snapshots and has no return-to-original feature.

## Summarization approximation

**Summarize from here** uses Pi's native tree navigation and branch summarization with the active model, then restores the selected prompt to the editor. Optional guidance is passed to Pi's summarizer.

Pi has no API for exact-prefix compaction at an arbitrary prompt. **Summarize up to here** uses Pi's supported replacement-session API: it summarizes messages before the selected prompt, creates a child session containing a visible summary context message followed by the original messages at/after that prompt, remaps checkpoints attached to preserved user prompts, and leaves the editor empty. Non-message session entries (for example labels and model-change entries) cannot be reconstructed through the public append API and are not copied.

## Shortcut limitation

Claude Code's exact double-Escape shortcut cannot be implemented safely: Pi exposes single shortcut registration and editor replacement, but no double-key sequence API or safe hook ahead of the built-in `Escape` interrupt. This package intentionally does not override `Escape`; use `/rewind`.

## Development

```bash
npm run check
npm test
npm run pack:check
```
