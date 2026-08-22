# pi-extensions

An npm-workspaces monorepo for independently installable [pi](https://github.com/earendil-works/pi) extensions.

## Commands

| Package | Command | Behavior |
| --- | --- | --- |
| `artifacts` | `/artifacts [prompt]` | Format a standalone artifact |
| `brief` | `/brief [prompt]` | Use the fewest correct words |
| `btw` | `/btw <question>` | Ask a side question without steering the main conversation |
| `party-mode` | `/party-mode [--party id] [--mode mode] [--non-interactive] [topic]` | Run an open-ended discussion among selected personas |
| `clear` | `/clear` | Start a new session (alias for `/new`) |
| `code-review` | `/code-review [level] [--fix] [--comment] [target]` | Precision-focused diff review with configurable effort levels |
| `test-review` | `/test-review [quality|full|trace|nfr|ci] [target] [flags]` | Risk-based test quality, coverage, NFR, architecture, and CI audit |
| `devil` | `/devil [prompt]` | Argue the strongest opposing position |
| `focus` | `/focus [prompt]` | Address only the specific request |
| `ghost` | `/ghost [prompt]` | Rewrite in a natural human voice |
| `godmode` | `/godmode [prompt]` | Answer directly and completely |
| `matrix` | `/matrix [prompt]` | Map a system and its relationships |
| `diff` | `/diff [branch]` | Browse uncommitted or branch changes interactively |
| `modelx` | `/modelx [provider/model]` | Select models and toggle persistent visibility |
| `permissions` | `/permissions [tool]` | Enable or disable session tools |
| `prime-agents` | `/agents`, `/fleet`, `/relay` | Spawn, inspect, and message child agent sessions |
| `tasks` | `/tasks` | Track multi-step work without spawning agents |
| `personality` | `/personality [companion\|operator\|neutral]` | Switch the agent's communication style |
| `rewind` | `/rewind` | Return to an earlier prompt for revision |
| `roast` | `/roast [prompt]` | Give blunt, constructive criticism |
| `silent` | `/silent [prompt]` | Return only the final artifact |
| `steal` | `/steal [locate\|extract\|build\|...]` | Port a feature from another coding agent into a pi extension (or extract patterns) |
| `worktree` | `/worktree [task\|list\|remove <path>]` | Create disposable Git checkouts for parallel work |
| `websearch` | `/websearch [query]` | Web search & fetch using provider auth configured in pi (adds `web_search`/`web_fetch` tools) |

## Agents and sessions

Link the unified `prime-agents` extension, then reload Pi:

```bash
npm run symlink:local
# In Pi: /reload
```

Open `/agents` and choose **View all agents** for the full-screen searchable session view. Use Up/Down to select, Right to expand child sessions, Left to collapse, Enter for details, and `Ctrl+O` to show the stored child program. In detail view, `m` messages an addressable child and `c` cancels an active local run.

Relay provides durable session messaging. Active in-process children can exchange parent/child/sibling messages; after a child run exits, mail can remain queued, but that in-memory child cannot currently be resumed under the same relay identity.

## Develop

```bash
npm install
npm run check
npm run symlink:local
```

The symlink script reads each package's `pi.extensions` manifest, so both `src/index.ts` and root `index.ts` layouts are supported.
## Install

Install one package:

```bash
pi install ./packages/<name>
```

Or test one without installing it:

```bash
pi -e ./packages/<name>/src/index.ts
```

Runtime npm packages belong in the package's `dependencies`; pi core packages belong in `peerDependencies` with `"*"`.
