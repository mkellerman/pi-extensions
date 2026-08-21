export const CODEX_ADAPTER = `## Adapter: codex

### Where the artifacts live

- **Source first**: the Codex CLI is largely open-source. If you have (or can
  clone) the repo, read it directly — this is Rule #0 and it beats every binary
  technique. Grep the source for the feature's command/tool name.
- **Installed CLI**: resolve with \`which codex\`. Depending on the build this is
  either a Node entrypoint bundling readable/minified JS, or a Rust-compiled
  binary. Check with \`file "$(readlink -f "$(which codex)")"\`.
- **Config & prompts**: readable files under \`~/.codex\` (settings, and any
  prompt/instruction templates). Read directly.

### How to read it

1. If it's Node/JS: grep the resolved entrypoint (and its \`node_modules\` or
   bundled dist) for an anchor phrase, then read the surrounding lines. Minified
   bundles: use \`steal_scan\`/\`steal_dump\` as for any plain-js artifact.
2. If it's a Rust binary: treat it like any compiled-binary artifact — anchor
   scan for embedded strings, dump regions. Rust format strings are split by
   interpolation, so anchor on a fixed literal substring, not a whole sentence.
3. Cross-check anything you extract against the open-source repo when available;
   the source is the ground truth and saves guessing at minified names.

### Concept map → pi

| codex primitive | pi equivalent |
| --- | --- |
| tool/function definitions | pi registered tools (typebox params) |
| sub-task / agent delegation | @tintinweb/pi-subagents spawn |
| approval / sandbox policy | pi permissions + session tool toggles |
| AGENTS.md project instructions | AGENTS.md (already shared) |
| config profiles | a JSON file under ~/.pi/agent/ |

### Gotchas

- Don't do binary archaeology when the source is a \`git clone\` away.
- Prompt/instruction text may live in the repo as separate template files rather
  than inline string literals — search filenames, not just contents.
`;
