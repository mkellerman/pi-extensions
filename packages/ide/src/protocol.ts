/**
 * protocol.ts — EXTERNAL INTEROP SURFACE. Do not rename these tokens.
 *
 * These are the wire constants of the editor extension this bridge talks to —
 * the one that already runs inside VS Code (and forks) and publishes a
 * discovery beacon on disk. They are that extension's protocol, not our design
 * choice: to attach to an editor the user already has installed, we must
 * reproduce them exactly. Everything else in this package is our own code and
 * phrasing; the vendor-specific strings are quarantined here and can be
 * overridden by environment for an alternative editor bridge.
 */

function env(name: string): string | undefined {
	const value = process.env[name];
	return value?.trim() ? value.trim() : undefined;
}

/** Directory (under $HOME) scanned for discovery lock files. */
export const LOCK_DIR = env("PI_IDE_LOCK_DIR") ?? ".claude/ide";

/** Authorization header the WebSocket handshake carries when a lock supplies a token. */
export const AUTH_HEADER = env("PI_IDE_AUTH_HEADER") ?? "X-Claude-Code-Ide-Authorization";

/** WebSocket subprotocol the editor's MCP server negotiates. */
export const SUBPROTOCOL = "mcp";

/** Notification the client emits after the MCP handshake so the editor learns the client pid. */
export const CONNECTED_NOTIFICATION = "ide_connected";

/** Notifications the editor pushes to the client (no reply expected). */
export const NOTIFY_SELECTION = "selection_changed";
export const NOTIFY_AT_MENTION = "at_mentioned";

/** MCP tool names the editor's server exposes (invoked via tools/call). */
export const RPC_OPEN_DIFF = "openDiff";
export const RPC_CLOSE_TAB = "close_tab";
export const RPC_CLOSE_ALL_DIFF_TABS = "closeAllDiffTabs";
export const RPC_GET_DIAGNOSTICS = "getDiagnostics";
export const RPC_EXECUTE_CODE = "executeCode";

/** Sentinels the openDiff result's first text item carries. */
export const DIFF_FILE_SAVED = "FILE_SAVED";
export const DIFF_REJECTED = "DIFF_REJECTED";
export const DIFF_TAB_CLOSED = "TAB_CLOSED";

/** URI scheme the editor uses for the proposed (right) pane of an open diff. */
export const RIGHT_PANE_SCHEME = "_claude_fs_right:";

/** Environment knobs (vendor names read as a compatibility shim). */
export const ENV_PORT = "CLAUDE_CODE_SSE_PORT";
export const ENV_HOST_OVERRIDE = "CLAUDE_CODE_IDE_HOST_OVERRIDE";
export const ENV_SKIP_VALID_CHECK = "CLAUDE_CODE_IDE_SKIP_VALID_CHECK";
