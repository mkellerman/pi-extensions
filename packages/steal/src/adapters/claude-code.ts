export const CLAUDE_CODE_ADAPTER = `## Adapter: claude-code

### Where the artifacts live

- **The CLI**: a single large compiled executable (Bun-embedded JS). Resolve it
  with \`which claude\` then \`readlink -f\` the symlink — it typically lands under
  a Homebrew Caskroom path ending in the version (e.g. \`.../claude-code/<ver>/claude\`).
  Prompt strings and dispatch code are embedded as text inside it.
- **Config, skills, plugins**: readable files under \`~/.claude\` (and project
  \`.claude/\`). Skills are markdown; plugins/settings are markdown + JSON. Read
  these directly — no binary work needed.

### How to read it

1. Determine the version from the resolved binary path (the version segment).
2. \`steal_scan\` the binary for a distinctive anchor phrase from the feature
   (a full sentence from its help text or a prompt line works best).
3. For each hit, \`steal_dump\` a window (try before≈60000, after≈20000 for a
   feature whose fragments are defined near each other) and read the region.
4. Minified template literals contain **real** embedded newlines and \`\\uXXXX\`
   escapes — apply the prettify step when reading, and prefer offset windows to
   \`strings\`, which fragments multi-line templates.
5. Follow variable references: prompt bodies are often assembled from short
   fragment consts (two/three-letter names). Scan for each fragment's assignment
   to reconstruct the whole template.

### Concept map → pi

| claude-code primitive | pi equivalent |
| --- | --- |
| \`Agent\` tool / subagent fan-out | @tintinweb/pi-subagents spawn (RPC or Agent tool) |
| ReportFindings / structured tool output | a registered typebox tool, or schema-validate a JSON reply |
| effort levels (low…max) | pi thinking levels (same names map 1:1) |
| CLAUDE.md conventions | AGENTS.md (pi's convention file) |
| cloud/ultra/workflow routing | not available — run the inline single-agent variant |
| persisted last-effort etc. | a small JSON file under ~/.pi/agent/ |

### Gotchas

- The binary is hundreds of MB — never dump it whole.
- Feature dispatch code (flag parsing, state, routing) sits near the prompt
  text; extract it too. The wiring is half the contract.
- Many features have an "inline, no-subagent" variant used when the Agent tool
  is unavailable. That variant is usually the right basis for a pi port.
`;
