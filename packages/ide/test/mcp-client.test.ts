import { describe, expect, it } from "vitest";
import { McpClient } from "../src/mcp-client.ts";
import type { RpcMessage, RpcSocket, SocketFactory } from "../src/types.ts";

class FakeSocket implements RpcSocket {
	sent: RpcMessage[] = [];
	private openCb?: () => void;
	private messageCb?: (data: string) => void;
	private closeCb?: () => void;
	private errorCb?: (err: Error) => void;
	/** Optional auto-responder invoked for each outgoing request frame. */
	responder?: (frame: RpcMessage) => RpcMessage | undefined;

	send(data: string): void {
		const frame = JSON.parse(data) as RpcMessage;
		this.sent.push(frame);
		const reply = this.responder?.(frame);
		if (reply) queueMicrotask(() => this.messageCb?.(JSON.stringify(reply)));
	}
	close(): void {
		this.closeCb?.();
	}
	onOpen(cb: () => void): void {
		this.openCb = cb;
	}
	onMessage(cb: (data: string) => void): void {
		this.messageCb = cb;
	}
	onClose(cb: () => void): void {
		this.closeCb = cb;
	}
	onError(cb: (err: Error) => void): void {
		this.errorCb = cb;
	}
	fireOpen(): void {
		this.openCb?.();
	}
	fireError(err: Error): void {
		this.errorCb?.(err);
	}
	push(msg: RpcMessage): void {
		this.messageCb?.(JSON.stringify(msg));
	}
}

function withFake(responder?: FakeSocket["responder"]): { socket: FakeSocket; factory: SocketFactory } {
	const socket = new FakeSocket();
	socket.responder = responder;
	const factory: SocketFactory = () => socket;
	return { socket, factory };
}

const initReplier = (frame: RpcMessage): RpcMessage | undefined =>
	frame.method === "initialize" ? { jsonrpc: "2.0", id: frame.id, result: {} } : undefined;

async function connected(socket: FakeSocket, client: McpClient): Promise<void> {
	const p = client.connect();
	socket.fireOpen();
	await p;
}

describe("McpClient", () => {
	it("completes the initialize handshake and sends the initialized notification", async () => {
		const { socket, factory } = withFake(initReplier);
		const client = new McpClient("ws://x", undefined, factory);
		await connected(socket, client);

		expect(socket.sent[0]).toMatchObject({ method: "initialize" });
		expect(socket.sent[1]).toMatchObject({ method: "notifications/initialized" });
		expect(client.isConnected).toBe(true);
	});

	it("sends the auth header only when a token is present", async () => {
		let captured: Record<string, string> | undefined;
		const socket = new FakeSocket();
		socket.responder = initReplier;
		const factory: SocketFactory = (_url, opts) => {
			captured = opts.headers;
			return socket;
		};
		const client = new McpClient("ws://x", "secret", factory);
		await connected(socket, client);
		expect(captured?.["X-Claude-Code-Ide-Authorization"]).toBe("secret");
	});

	it("routes a tool call through tools/call and unwraps content", async () => {
		const { socket, factory } = withFake((frame) => {
			if (frame.method === "initialize") return { jsonrpc: "2.0", id: frame.id, result: {} };
			if (frame.method === "tools/call") {
				return { jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: "ok" }] } };
			}
			return undefined;
		});
		const client = new McpClient("ws://x", undefined, factory);
		await connected(socket, client);
		const content = await client.callTool("getDiagnostics", { uri: "file:///a" });
		expect(content).toEqual([{ type: "text", text: "ok" }]);
		expect(socket.sent.at(-1)).toMatchObject({ method: "tools/call", params: { name: "getDiagnostics", arguments: { uri: "file:///a" } } });
	});

	it("dispatches server notifications to subscribers", async () => {
		const { socket, factory } = withFake(initReplier);
		const client = new McpClient("ws://x", undefined, factory);
		await connected(socket, client);
		const seen: unknown[] = [];
		client.onNotification("selection_changed", (p) => seen.push(p));
		socket.push({ jsonrpc: "2.0", method: "selection_changed", params: { filePath: "/a" } });
		expect(seen).toEqual([{ filePath: "/a" }]);
	});

	it("rejects in-flight requests when the socket closes", async () => {
		const { socket, factory } = withFake(initReplier);
		const client = new McpClient("ws://x", undefined, factory);
		await connected(socket, client);
		const pending = client.request("tools/call", {});
		let closed = false;
		client.onClose(() => {
			closed = true;
		});
		client.close();
		await expect(pending).rejects.toThrow(/closed/);
		expect(client.isConnected).toBe(false);
		expect(closed).toBe(true);
	});

	it("fails connect when the socket errors before opening", async () => {
		const { socket, factory } = withFake(initReplier);
		const client = new McpClient("ws://x", undefined, factory);
		const p = client.connect();
		socket.fireError(new Error("refused"));
		await expect(p).rejects.toThrow(/refused/);
	});
});
