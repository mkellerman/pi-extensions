# Changelog

## Unreleased

- Adds the reliable saved-file host layer: bounded workspace inspection and explicit watches, guarded Git operations, project manifest/scripts and extension-owned development processes, an independent preview-only LSP client, and allowlisted VS Code CLI operations.
- Keeps project, VS Code CLI, and connected-editor capability sources explicit and documents their divergence and exclusions.
- Preserves existing editor bridge diagnostics, runtime execution, selection, mentions, and lifecycle behavior.

## 0.1.0

- Initial release.
- Auto-discovers a running editor for the current workspace via its on-disk lock
  beacon and connects over a WebSocket MCP session.
- Surfaces the editor's live selection in pi's status bar and inserts editor
  file mentions (`@path#Lstart-end`) into the prompt.
- Adds the `ide_diagnostics` tool (workspace- or file-scoped) and reports
  diagnostics newly introduced by pi's edits.
- Adds the `ide_execute` tool to run code in the editor's runtime.
- Adds the `/ide` command to connect, reconnect, or disconnect.
