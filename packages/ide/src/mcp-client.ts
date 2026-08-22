/**
 * mcp-client.ts — a minimal MCP client spoken over a WebSocket.
 *
 * pi has no MCP-client API of its own, so the bridge opens the socket to the
 * editor's MCP server and speaks JSON-RPC 2.0 directly: an `initialize`
 * handshake, request/response for tool calls, and one-way notifications in both
 * directions. The socket is injected (`SocketFactory`) so tests drive it with a
 * fake and no real network is involved.
 */

import { AUTH_HEADER, SUBPROTOCOL } from "./protocol.js";
import type { RpcMessage, RpcSocket, SocketFactory } from "./types.js";

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "pi-ide", version: "0.1.0" };

type Pending = { resolve: (value: unknown) => void; reject: (err: Error) => void };
type NotificationHandler = (params: unknown) => void;

export class McpClient {
	private socket: RpcSocket | undefined;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly handlers = new Map<string, Set<NotificationHandler>>();
	private readonly closeHandlers = new Set<() => void>();
	private opened = false;
	private closed = false;

	constructor(
		private readonly url: string,
		private readonly authToken: string | undefined,
		private readonly makeSocket: SocketFactory,
	) {}

	/** Open the socket and complete the MCP initialize handshake. */
	async connect(): Promise<void> {
		const headers: Record<string, string> = {};
		if (this.authToken) headers[AUTH_HEADER] = this.authToken;
		const socket = this.makeSocket(this.url, { protocols: [SUBPROTOCOL], headers });
		this.socket = socket;

		socket.onMessage((data) => this.receive(data));
		socket.onClose(() => this.handleClose());
		socket.onError((err) => this.handleClose(err));

		await new Promise<void>((resolve, reject) => {
			socket.onOpen(() => {
				this.opened = true;
				resolve();
			});
			socket.onError((err) => {
				if (!this.opened) reject(err);
			});
		});

		await this.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: CLIENT_INFO,
		});
		this.notify("notifications/initialized", {});
	}

	/** Send a request and await its response. */
	request(method: string, params: unknown): Promise<unknown> {
		if (this.closed || !this.socket) return Promise.reject(new Error("MCP client is not connected"));
		const id = this.nextId++;
		const frame: RpcMessage = { jsonrpc: "2.0", id, method, params };
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.socket?.send(JSON.stringify(frame));
		});
	}

	/** Send a fire-and-forget notification. */
	notify(method: string, params: unknown): void {
		if (this.closed || !this.socket) return;
		const frame: RpcMessage = { jsonrpc: "2.0", method, params };
		this.socket.send(JSON.stringify(frame));
	}

	/** Invoke one of the editor's tools by name (MCP tools/call). */
	async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
		const result = (await this.request("tools/call", { name, arguments: args })) as {
			content?: unknown;
		};
		return result?.content ?? result;
	}

	/** Subscribe to a server-pushed notification. Returns an unsubscribe function. */
	onNotification(method: string, handler: NotificationHandler): () => void {
		const set = this.handlers.get(method) ?? new Set();
		set.add(handler);
		this.handlers.set(method, set);
		return () => set.delete(handler);
	}

	/** Subscribe to connection closure. Returns an unsubscribe function. */
	onClose(handler: () => void): () => void {
		this.closeHandlers.add(handler);
		return () => this.closeHandlers.delete(handler);
	}

	/** Close the socket and reject any in-flight requests. */
	close(): void {
		if (this.closed) return;
		this.socket?.close();
		this.handleClose();
	}

	get isConnected(): boolean {
		return this.opened && !this.closed;
	}

	private receive(data: string): void {
		let frame: RpcMessage;
		try {
			frame = JSON.parse(data) as RpcMessage;
		} catch {
			return;
		}
		if (frame.id !== undefined && (frame.result !== undefined || frame.error !== undefined)) {
			const pending = this.pending.get(frame.id as number);
			if (!pending) return;
			this.pending.delete(frame.id as number);
			if (frame.error) pending.reject(new Error(frame.error.message));
			else pending.resolve(frame.result);
			return;
		}
		if (frame.method) {
			const set = this.handlers.get(frame.method);
			if (!set) return;
			for (const handler of set) {
				try {
					handler(frame.params);
				} catch {
					// A handler throwing must not tear down the connection.
				}
			}
		}
	}

	private handleClose(err?: Error): void {
		if (this.closed) return;
		this.closed = true;
		const reason = err ?? new Error("MCP connection closed");
		for (const pending of this.pending.values()) pending.reject(reason);
		this.pending.clear();
		for (const handler of this.closeHandlers) {
			try {
				handler();
			} catch {
				// A close observer must not prevent other cleanup observers.
			}
		}
	}
}
