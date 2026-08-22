# @mkellerman/pi-code-review

A precision-focused `/code-review` extension with configurable effort levels,
fix and comment modes, and structured findings.

```bash
pi install ./packages/code-review
```

## Usage

```
/code-review [low|medium|high|xhigh|max|ultra] [--fix] [--comment] [<pr#>|<branch>|<path>]
/review ...   # alias
```

Reviews the current diff (committed + working tree), or the given PR number,
branch, or path, for correctness bugs and reuse/simplification/efficiency
cleanups.

## Effort levels

| Level | Shape | Cap |
| --- | --- | --- |
| `low` | 1 diff-only pass, no context reads, skips test files | ≤4 findings |
| `medium` | 8 finder angles, precision-biased, dedup + self-check | ≤8 |
| `high` | 8 finder angles, recall-biased | ≤10 |
| `xhigh` / `max` | 10 finder angles + gap sweep | ≤15 |
| `ultra` | not available in pi — falls back to a local `max` review | ≤15 |

With no level given, it reuses the level you typed last (persisted in
`~/.pi/agent/code-review.json`); first-ever run defaults to `medium`.

The review covers line-by-line diff scanning, removed behavior, cross-file
callers, language pitfalls, wrapper correctness, reuse, simplification,
efficiency, implementation altitude, and applicable project conventions.
When subagents are unavailable, it runs the same checks in a single inline pass.

## Flags

- `--fix` — after the report, apply the findings to the working tree (skipping
  false positives and out-of-scope fixes, with a note per skip).
- `--comment` — if the target is a GitHub PR, post each finding as an inline PR
  comment via `gh api`.

## Findings output

At `medium` and above, the model reports through a registered
`report_findings` tool (file, line, summary, ≤60-char short summary, concrete
failure scenario, category), ranked most-severe first — and re-reports with
per-finding outcomes (`fixed` / `skipped` / `no_change_needed`) when findings
get fixed later in the session. At `low`, findings are plain
`file:line — summary` text.
