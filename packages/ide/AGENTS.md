# pi-ide — contributor and agent guide

## Architecture

The package has two independent layers.

### Existing editor bridge (`editor_*` capability family)

```text
src/protocol.ts    external bridge interop constants
src/types.ts       bridge types and injected seams
src/discovery.ts   lock discovery and validation
src/mcp-client.ts  MCP-over-WebSocket client
src/format.ts      bridge wire/display transforms
src/bridge.ts      diagnostics, diff, and connection operations
src/system.ts      Node/ws bridge implementations
```

This layer powers selection/mention events, `/ide`, `ide_diagnostics`, and `ide_execute`. Preserve it; host features must not expand their reliance on it.

### Reliable host layer

```text
src/host.ts        argv runner, saved-file filesystem seam, owned process manager
src/workspace.ts   bounded saved-file inspection and explicit watches
src/git.ts         fixed Git inspection and guarded mutation argv
src/project.ts     manifest/script support, generic audited execution, port parsing
src/lsp.ts         independent Content-Length LSP client and edit previews
src/vscode.ts      VS Code CLI detection, fixed operations, URI allowlist
src/host-tools.ts  compact ide_* tool schemas, taxonomy, confirmation/refusal wiring
src/index.ts       extension lifecycle and both-layer registration/cleanup
```

## Capability taxonomy

- **`project_*`**: host filesystem, Git, scripts/Pi-managed processes, and independent LSP. These are saved-file/project results, never authoritative VS Code state.
- **`vscode_cli_*`**: CLI launch/navigation and installed-extension inventory. These describe CLI requests, not live editor state.
- **`editor_*`**: connected bridge events and actions. Only these may describe data supplied by the editor bridge.

Concrete tools remain compact: `ide_workspace`, `ide_git`, `ide_project`, `ide_lsp`, `ide_vscode`, plus existing `ide_diagnostics` and `ide_execute`.

## Invariants

- Keep `protocol.ts` wire strings verbatim.
- Keep bridge filesystem/socket I/O injected.
- Reuse pi core read/write/edit/bash tools; do not add generic duplicates.
- Host project and LSP operations use saved files only. Never claim unsaved-buffer access.
- Spawn with executable plus argv and `shell: false`; never build shell command strings.
- Read-only inspection may run directly. Git/project mutations and arbitrary project execution require interactive confirmation and are refused headlessly.
- Dependency installation, package-manager installer operations, and shell frontends are unsupported.
- Track and clean up all extension-owned watches, LSP processes/connections, and dev processes.
- Independent LSP uses Content-Length framing, bounded messages/files/previews, and timeouts. Formatting, rename, and code actions return previews only; never apply edits or execute attached commands.
- Git is repository state, not VS Code SCM state. Pi-managed processes are not integrated terminals. Project scripts are not VS Code tasks.
- VS Code CLI operations are fixed and capability-detected. Validate allowed `file:`, `http:`, `https:`, VS Code file-resource, and remote-resource URIs. Reject `command:` and keep command execution separate.
- Do not add integrated-terminal control, task/debug launch, arbitrary VS Code commands, extension installation, unsaved-buffer access, or new VS Code-side bridge features under this scope.

## Tests

Each focused module has a matching test file. Use injected filesystem, runner, transport, and extension seams; tests must not require an editor or language server.

```bash
npm run check -w packages/ide
npm test -w packages/ide
npm run lint -w packages/ide
npm run pack:check -w packages/ide
```
