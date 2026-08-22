/**
 * types.ts — shared types for the editor-bridge extension.
 */

/** Parsed contents of one discovery lock file. */
export interface LockInfo {
	/** TCP port the editor's MCP server listens on (the lock filename stem). */
	port: number;
	/** Process id that owns the editor, when the lock records one. */
	pid?: number;
	/** Editor display name, when recorded. */
	ideName?: string;
	/** True when the transport is a raw WebSocket (vs. legacy SSE). */
	useWebSocket: boolean;
	/** True when the editor process runs on the Windows host (WSL bridging). */
	runningInWindows: boolean;
	/** Bearer token the WebSocket handshake must present, when recorded. */
	authToken?: string;
	/** Workspace roots the editor has open. */
	workspaceFolders: string[];
}

/** A connectable editor endpoint resolved from a valid lock. */
export interface IdeEndpoint {
	url: string;
	name: string;
	port: number;
	authToken?: string;
	workspaceFolders: string[];
	/** Whether the lock passed the cwd/port validity check. */
	valid: boolean;
}

/** The editor's current text selection, surfaced from a selection_changed notification. */
export interface Selection {
	filePath?: string;
	/** 1-based first line of the selection. */
	lineStart?: number;
	/** Number of selected lines. */
	lineCount: number;
	text?: string;
}

/** A file reference the editor asked to mention, from an at_mentioned notification. */
export interface Mention {
	filePath: string;
	/** 0-based on the wire; normalized to 1-based by the formatter. */
	lineStart?: number;
	lineEnd?: number;
}

/** One editor diagnostic (a subset of the LSP shape we rely on). */
export interface Diagnostic {
	message: string;
	severity?: number;
	source?: string;
	range?: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
}

/** Diagnostics grouped by document URI, as getDiagnostics returns them. */
export interface FileDiagnostics {
	uri: string;
	diagnostics: Diagnostic[];
}

/** Outcome of an openDiff round trip. */
export type DiffOutcome =
	| { outcome: "saved"; newContents: string }
	| { outcome: "rejected" }
	| { outcome: "closed" };

/** Injected filesystem/environment access so discovery stays testable. */
export interface DiscoveryDeps {
	readdir(dir: string): Promise<string[]>;
	readFile(path: string): Promise<string>;
	stat(path: string): Promise<{ mtimeMs: number }>;
	isPidAlive(pid: number): boolean;
	probeTcp(host: string, port: number): Promise<boolean>;
	homedir(): string;
	env(name: string): string | undefined;
	cwd(): string;
}

/** A JSON-RPC frame in either direction. */
export interface RpcMessage {
	jsonrpc: "2.0";
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

/** Minimal duplex message socket, so the MCP client can run on `ws` or a fake. */
export interface RpcSocket {
	send(data: string): void;
	close(): void;
	onOpen(cb: () => void): void;
	onMessage(cb: (data: string) => void): void;
	onClose(cb: () => void): void;
	onError(cb: (err: Error) => void): void;
}

/** Opens a socket to a WebSocket URL with the given subprotocol and headers. */
export type SocketFactory = (
	url: string,
	opts: { protocols: string[]; headers: Record<string, string> },
) => RpcSocket;
