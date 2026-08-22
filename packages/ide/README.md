# @mkellerman/pi-ide

Run pi beside an editor with two deliberately separate integration layers:

1. the existing optional editor bridge for connected-editor events and actions; and
2. a reliable host layer for saved project files, Git, project scripts/processes, an independent LSP client, and supported VS Code CLI operations.

```bash
pi install ./packages/ide
```

## Capability taxonomy

The compact `ide_*` tools expose three distinct capability families. Results include a `source` field where practical so one family is not mistaken for another.

| Capability family | Concrete tools | Meaning |
| --- | --- | --- |
| **`project_*`** | `ide_workspace`, `ide_git`, `ide_project`, `ide_lsp` | Host filesystem, repository, subprocess, and independently launched/configured language-server state. Saved files only. |
| **`vscode_cli_*`** | `ide_vscode` | VS Code CLI detection, launch/navigation, and installed-extension inventory. This is launch-time CLI behavior, not a live window API. |
| **`editor_*`** | `ide_diagnostics`, `ide_execute`, selection/mention events, `/ide` | State or actions supplied by the connected editor bridge. These preserve the original bridge behavior. |

Project or independent-LSP results are never represented as authoritative VS Code state. Git output is repository state, not the state, grouping, selection, or decorations currently shown by VS Code's SCM UI.

## Quick start

Most features work without an editor connection. Start pi in the project and ask
for the outcome you want; the model chooses the appropriate `ide_*` tool.

```text
You: What kind of project is this, and which checks does it define?
You: Show the current Git status and the last five commits.
You: Run the declared test script.
You: Start the dev server and tell me which port it opens.
You: Open src/index.ts at line 80 in VS Code.
```

Run `/ide` only when you need state supplied by the connected editor bridge:

```text
/ide
```

A successful connection activates `ide_diagnostics` and `ide_execute` for the
model. They remain inactive—and consume no model tool context—when no editor is
connected. Disconnecting through `/ide` deactivates them again. The host tools
remain available because they operate on saved project state independently.

## Interaction examples

### Inspect the workspace

```text
You: List this workspace to depth 2, excluding hidden files.
You: Watch packages/api for saved-file changes.
You: What changed in that watch since the last check?
```

Use pi's normal `read`, `write`, and edit tools for file contents and mutations.
`ide_workspace` adds bounded inspection and saved-file change observation; it
does not see unsaved buffers.

### Work with Git

```text
You: Show the unstaged diff.
You: List branches and tell me which one is current.
You: Stage packages/ide/README.md.
You: Commit the staged documentation with message "docs: explain IDE usage".
You: Show unresolved merge conflicts.
```

Inspection is immediate. Stage, commit, branch, and conflict mutations display a
confirmation prompt before running.

### Detect and run project scripts

```text
You: Detect the project manifests and dependency manager.
You: List package.json scripts.
You: Run the typecheck script.
You: Start the dev script, then show its recent output and detected ports.
You: Stop the process you started.
```

These are pi-managed subprocesses, not VS Code tasks or integrated terminals.
Only declared scripts or separately confirmed executable-plus-argv requests run.
Dependency installation is intentionally unsupported.

### Query an independent language server

```text
You: Start typescript-language-server --stdio and find workspace symbols matching UserService.
You: Find references to the symbol at src/auth.ts line 24, column 10.
You: Preview how the LSP would format src/index.ts.
You: Preview renaming the symbol at line 24, column 10 to AccountService.
You: Show available code actions for lines 20 through 25.
```

`ide_lsp` reads saved files and uses a separate LSP process or configured socket.
Formatting, rename, and code actions return edit previews; they never apply edits
automatically. Results may differ from VS Code's own language-server state.

### Launch and navigate VS Code

```text
You: Check whether the VS Code CLI is available.
You: Open this workspace in a reused VS Code window.
You: Open packages/ide/src/index.ts at line 120, column 1.
You: Show a VS Code diff between src/old.ts and src/new.ts.
You: List installed VS Code extensions.
```

CLI operations request launch or navigation. They cannot inspect the active tab,
unsaved buffers, panels, or post-launch window state.

### Use the connected editor bridge

After `/ide` reports a connection:

```text
You: Check the current editor diagnostics.
You: Check diagnostics only for packages/ide/src/index.ts.
You: Run this Python snippet in the active notebook kernel.
```

The bridge can also surface editor selections in pi's status and insert explicit
`@file#Lstart-end` mentions. Diagnostics are whatever the connected bridge reports;
they are not guaranteed to mirror every item visible in VS Code's Problems panel.

## Tool reference

| Tool | Connection required? | Typical use |
| --- | --- | --- |
| `ide_workspace` | No | Inspect and watch saved project files |
| `ide_git` | No | Inspect or safely mutate repository state |
| `ide_project` | No | Detect manifests, run scripts, manage dev processes and ports |
| `ide_lsp` | No | Independent symbols, references, formatting and refactor previews |
| `ide_vscode` | No | Launch/navigate VS Code through its CLI |
| `ide_diagnostics` | Yes | Read diagnostics reported by the editor bridge |
| `ide_execute` | Yes | Execute code in an editor-hosted runtime |

## Host-layer tools

### `ide_workspace`

Inspects the saved workspace and manages explicit filesystem watches.

Actions:

- `inspect` — stat one workspace path.
- `list` — bounded directory traversal; default 200 entries, hard maximum 500, maximum depth 8. Common generated directories are skipped.
- `watch` / `unwatch` — explicitly start or stop an extension-owned filesystem watch.
- `changes` — read bounded events from that watch. The rolling event buffer holds at most 500 entries.

Watch events describe changes observed on disk. They cannot see unsaved buffers, editor dirty state, virtual documents, or which files an editor has open. Recursive `fs.watch` support and event coalescing vary by operating system and filesystem; events can be duplicated, renamed, or omitted by the host. Watches are cleaned up on session shutdown.

Use pi's core `read`, `write`, and edit tools for generic file content operations; this package does not duplicate them.

### `ide_git`

Read-only actions (`status`, `diff`, `log`, `branches`, `conflicts`) run directly. Mutating actions require an interactive confirmation and are refused in headless sessions:

- `stage`
- `commit`
- `create_branch`
- `switch_branch`
- `conflict_take` (`ours` or `theirs` for explicit paths)
- `abort_operation` (`merge`, `rebase`, or `cherry-pick`)

Arguments are fixed argv arrays with no shell interpolation. Paths are constrained to the workspace and separated with `--`. This tool does not operate VS Code source-control providers, staged-change UI, SCM input boxes, or extension-specific SCM state.

### `ide_project`

Detects common saved manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, Maven, and Gradle) without claiming deep support for every ecosystem.

Declared `package.json` scripts are the primary execution path. They run as `npm run <script> -- <args>`. Compiler, lint, and test scripts are ordinary project subprocesses, **not VS Code tasks**. Explicit executable-plus-argv foreground or development-process launches are also available, but require interactive confirmation and reject shells, package managers, and installer frontends. Dependency installation is intentionally unsupported.

Long-running development commands are extension-owned Pi processes, **not VS Code integrated terminals**. `processes`, `process_output`, `ports`, and `stop_process` only address processes started through this extension. Output is retained with a bounded tail, processes are stopped on session shutdown, and port detection is a best-effort scan of their captured output; it is not an authoritative system socket inventory.

### `ide_lsp`

Creates a direct, independent LSP connection using either:

- an explicit language-server executable with argv over stdio; or
- an explicitly configured host/port socket.

The client uses `Content-Length` JSON-RPC framing and supports:

- workspace and document symbols;
- references;
- document formatting;
- rename; and
- code actions.

Formatting, rename, and code actions return bounded edit previews. They never write files and never execute commands attached to code actions. Documents are opened from saved disk content only (maximum 2 MiB per file). Sessions have request timeouts, a 4 MiB message cap, a 1,000-message cap, at most 100 pending requests, and at most 200 preview edits. Each operation's independent client/process is tracked and closed by the extension.

An independent server can use a different binary, version, configuration, plugin set, workspace model, environment, or cache than VS Code. Its symbols, references, formatting, rename, and actions may therefore diverge from the connected editor. `ide_lsp` results use the `project_independent_lsp` source and explicitly set `authoritativeVsCodeState: false`.

### `ide_vscode`

Detects `code`, `code-insiders`, or `codium` (or `PI_IDE_VSCODE_CLI`) and supports only:

- capability/version detection;
- installed-extension listing;
- opening a saved workspace file;
- file/line navigation;
- opening a two-file diff; and
- validated URI launch.

Allowed URI classes are local `file:`, `http:`, `https:`, VS Code file-resource URIs, and validated `vscode-remote:` resources. `command:` URIs are rejected by default. Command execution remains a separately audited argv operation and is never smuggled through URI dispatch.

The CLI can request launch/navigation, but cannot prove which window handled the request, read post-launch window state, access unsaved buffers, or guarantee completion of UI work. Extension inventory depends on the CLI's selected profile and environment. Profiles, portable installs, tunnels, containers, WSL, SSH remotes, and other remote extension hosts can expose a different extension set or filesystem than the local CLI. This package does not install, uninstall, enable, or disable extensions.

## Existing editor bridge

The original bridge behavior remains available:

- automatic discovery and `/ide` connect/reconnect/disconnect;
- live selection status and file mentions;
- `ide_diagnostics`, reflecting diagnostics reported by the connected editor bridge; and
- `ide_execute`, executing code only when the connected bridge exposes an active runtime such as a notebook kernel.

Editors publish lock files under the configured lock directory. The extension selects a compatible workspace endpoint, connects over WebSocket MCP, authenticates from the lock, and preserves diagnostics-delta reporting after pi edits. The host layer does not expand or depend on that bridge.

## Configuration

| Environment variable | Effect |
| --- | --- |
| `PI_IDE_LOCK_DIR` | Editor-bridge lock directory under `$HOME`. Default `.claude/ide`. |
| `PI_IDE_AUTH_HEADER` | Editor-bridge authentication header. |
| `PI_IDE_VSCODE_CLI` | Explicit VS Code-compatible CLI executable/path. |
| `CLAUDE_CODE_SSE_PORT` | Prefer the editor bridge on this port. |
| `CLAUDE_CODE_IDE_HOST_OVERRIDE` | Connect the bridge to this host instead of loopback. |
| `CLAUDE_CODE_IDE_SKIP_VALID_CHECK` | Skip bridge workspace/port validity checks. |

## Explicit exclusions

This host-only scope does **not** implement or claim:

- VS Code integrated-terminal creation, input, output, or control;
- VS Code task launch or task state;
- VS Code debug launch, debug adapter, breakpoint, or session control;
- unsaved-buffer, dirty-document, virtual-document, or editor-tab access through the host layer;
- arbitrary `command:` URI or VS Code command dispatch;
- dependency installation or package-manager install/add/update operations;
- VS Code-side bridge additions, auto-installation, or extension management;
- authoritative VS Code SCM, LSP, profile, window, or remote-host state from project/CLI tools; or
- silent file mutation from independent LSP formatting, rename, or code actions.

## Development

```bash
npm run check -w packages/ide
npm test -w packages/ide
npm run lint -w packages/ide
npm run pack:check -w packages/ide
```
