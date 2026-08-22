/**
 * bridge.ts — high-level editor connection built on discovery + mcp-client.
 *
 * Connects to the newest valid editor endpoint, runs the handshake, announces
 * the client pid, and exposes the small set of operations the extension needs:
 * open a diff and await the user's verdict, snapshot/compare diagnostics, and
 * close tabs on teardown. Notification wiring is left to the caller via the
 * exposed client.
 */

import { discover } from "./discovery.js";
import {
	interpretDiff,
	newDiagnostics,
	normalizeUri,
	parseDiagnostics,
} from "./format.js";
import { McpClient } from "./mcp-client.js";
import {
	CONNECTED_NOTIFICATION,
	RPC_CLOSE_ALL_DIFF_TABS,
	RPC_CLOSE_TAB,
	RPC_GET_DIAGNOSTICS,
	RPC_OPEN_DIFF,
} from "./protocol.js";
import type {
	Diagnostic,
	DiffOutcome,
	DiscoveryDeps,
	IdeEndpoint,
	SocketFactory,
} from "./types.js";

export interface IdeConnection {
	client: McpClient;
	endpoint: IdeEndpoint;
}

/**
 * Discover and connect to the best available editor. Only `ws://` endpoints are
 * supported today; an `http`/SSE endpoint is reported as skipped. Returns
 * undefined when nothing is connectable.
 */
export async function connect(
	deps: DiscoveryDeps,
	makeSocket: SocketFactory,
	pid: number,
): Promise<IdeConnection | undefined> {
	const endpoints = await discover(deps);
	const endpoint = endpoints.find((e) => e.url.startsWith("ws://"));
	if (!endpoint) return undefined;

	const client = new McpClient(endpoint.url, endpoint.authToken, makeSocket);
	await client.connect();
	client.notify(CONNECTED_NOTIFICATION, { pid });
	return { client, endpoint };
}

/** Open a diff tab for a proposed change and resolve with the user's verdict. */
export async function openDiff(
	client: McpClient,
	args: { filePath: string; original: string; proposed: string; tabName: string },
): Promise<DiffOutcome> {
	const content = await client.callTool(RPC_OPEN_DIFF, {
		old_file_path: args.filePath,
		new_file_path: args.filePath,
		new_file_contents: args.proposed,
		tab_name: args.tabName,
	});
	return interpretDiff(content, args.proposed, args.original);
}

/** Close a single diff tab by name (best effort). */
export async function closeTab(client: McpClient, tabName: string): Promise<void> {
	try {
		await client.callTool(RPC_CLOSE_TAB, { tab_name: tabName });
	} catch {
		// Teardown races are expected; ignore.
	}
}

/** Close every diff tab this bridge opened (best effort). */
export async function closeAllDiffTabs(client: McpClient): Promise<void> {
	try {
		await client.callTool(RPC_CLOSE_ALL_DIFF_TABS, {});
	} catch {
		// ignore
	}
}

/** Fetch diagnostics, optionally for one file URI. */
export async function getDiagnostics(client: McpClient, uri?: string): Promise<Diagnostic[]> {
	const args = uri ? { uri } : {};
	const content = await client.callTool(RPC_GET_DIAGNOSTICS, args);
	const files = parseDiagnostics(content);
	if (!uri) return files.flatMap((f) => f.diagnostics);
	const key = normalizeUri(uri);
	const match = files.find((f) => normalizeUri(f.uri) === key);
	return match?.diagnostics ?? [];
}

/**
 * Tracks a per-file diagnostics baseline so that, after an edit, only newly
 * introduced diagnostics are reported. Keyed by normalized file path.
 */
export class DiagnosticsTracker {
	private readonly baseline = new Map<string, Diagnostic[]>();

	constructor(private readonly client: McpClient) {}

	/** Snapshot a file's diagnostics before it is edited. */
	async snapshot(filePath: string): Promise<void> {
		try {
			const current = await getDiagnostics(this.client, `file://${filePath}`);
			this.baseline.set(normalizeUri(`file://${filePath}`), current);
		} catch {
			// A failed snapshot just means no baseline; nothing to report later.
		}
	}

	/** Report diagnostics newly introduced in a file since its snapshot. */
	async since(filePath: string): Promise<Diagnostic[]> {
		const key = normalizeUri(`file://${filePath}`);
		const base = this.baseline.get(key);
		if (!base) return [];
		try {
			const after = await getDiagnostics(this.client, `file://${filePath}`);
			return newDiagnostics(base, after);
		} catch {
			return [];
		}
	}

	reset(): void {
		this.baseline.clear();
	}
}
