# @mkellerman/pi-party-mode

A Pi extension for open-ended, multi-persona discussions. It preserves the Party Mode command surface while using an original Pi-native implementation and facilitation prompt.

## Install

```bash
pi install ./packages/party-mode
```

For development:

```bash
pi -e ./packages/party-mode/src/index.ts
```

## Command

```text
/party-mode
/party-mode Discuss the retry design
/party-mode --party review Review this API
/party-mode --group discovery Explore onboarding ideas
/party-mode --mode auto Discuss the architecture
/party-mode --mode subagent Discuss the architecture
/party-mode --mode agent-team Discuss the architecture
/party-mode --subagents Discuss the architecture
/party-mode --non-interactive "Choose a cache strategy"
/party-mode --list-groups
/party-mode status
/party-mode off
```

Supported compatibility options:

- `--party <id>` and `--group <id>` select a named group.
- `--mode session|auto|subagent|agent-team` records the preferred execution mechanism. Unsupported mechanisms silently use inline voices.
- `--subagents` is the legacy alias for `--mode subagent`.
- `--list-groups` shows available groups.
- `--non-interactive` runs the supplied topic once and then exits Party Mode.

Starting Party Mode or switching groups opens with brief in-character introductions from the selected members. With no topic, they introduce themselves and invite the user to begin; with a topic, introductions lead directly into the discussion.

Without `--non-interactive`, the selected room remains active until `/party-mode off`. State follows the active Pi session branch.

## Persona discovery

Party Mode discovers user personas from `~/.pi/agent/agents/*.md`. In trusted projects it also discovers the nearest `.pi/agents/*.md`. Discovered personas form the `installed` group and can be referenced by file stem from custom groups.

Project-local persona prompts are ignored unless the project is trusted.

## Configuration

Global configuration: `~/.pi/agent/party-mode.json`

Project configuration: `.pi/party-mode.json` (trusted projects only)

Project values override global values; party maps are merged.

```json
{
  "defaultParty": "architecture",
  "defaultMode": "auto",
  "parties": {
    "architecture": {
      "description": "Architecture review group",
      "scene": "A design review at a whiteboard",
      "openCast": false,
      "members": [
        "reviewer",
        {
          "id": "operator",
          "name": "Operator",
          "role": "Focuses on deployment, observability, and recovery",
          "voice": "Practical, terse, and suspicious of hidden operational work.",
          "color": "bright-yellow"
        }
      ]
    }
  }
}
```

String members resolve discovered Pi personas. Object members define local personas directly. Built-in groups are `core`, `bmad-code`, `review`, and `discovery`. The `bmad-code` group contains BMAD Method's public default software-delivery roster: Mary, John, Winston, Amelia, and Sally.

## Speaker colors

Each participant's `**Name:**` label is tinted in the transcript, and any emoji or icons the model adds to speaker labels are stripped. Colors are assigned automatically from a palette by roster position; set `color` on a persona (in group config or persona frontmatter) to pick one explicitly. Accepted values: `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, and their `bright-` variants. The colors use the terminal's own palette, so they follow your theme.

Run it with:

```text
/party-mode --party bmad-code Discuss the implementation plan
```

## Adapted principles

The implementation retains the reusable behavioral core:

- named and replaceable participant groups;
- installed and custom persona resolution;
- interactive and one-run lifecycles;
- mode selection with graceful degradation;
- relevance-based participation rather than equal airtime;
- direct interaction and productive disagreement;
- continuity across session turns;
- adaptive casting when a group allows it.

No BMAD source code or distinctive prompt wording is included.
