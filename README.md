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
| `devil` | `/devil [prompt]` | Argue the strongest opposing position |
| `focus` | `/focus [prompt]` | Address only the specific request |
| `ghost` | `/ghost [prompt]` | Rewrite in a natural human voice |
| `godmode` | `/godmode [prompt]` | Answer directly and completely |
| `matrix` | `/matrix [prompt]` | Map a system and its relationships |
| `diff` | `/diff [branch]` | Browse uncommitted or branch changes interactively |
| `modelx` | `/modelx [provider/model]` | Select models and toggle persistent visibility |
| `permissions` | `/permissions [tool]` | Enable or disable session tools |
| `personality` | `/personality [companion\|operator\|neutral]` | Switch the agent's communication style |
| `rewind` | `/rewind` | Return to an earlier prompt for revision |
| `roast` | `/roast [prompt]` | Give blunt, constructive criticism |
| `silent` | `/silent [prompt]` | Return only the final artifact |
| `steal` | `/steal [locate\|extract\|build\|...]` | Port a feature from another coding agent into a pi extension (or extract patterns) |
| `worktree` | `/worktree [task\|list\|remove <path>]` | Create disposable Git checkouts for parallel work |
| `websearch` | `/websearch [query]` | Web search & fetch using provider auth configured in pi (adds `web_search`/`web_fetch` tools) |

## Develop

```bash
npm install
npm run check
pi -e ./packages/<name>/src/index.ts
```

When adding a package, link its source directory so Pi discovers it after `/reload`:

```bash
ln -s ../../packages/<name>/src .pi/extensions/<name>
```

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
