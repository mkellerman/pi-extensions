import { describe, expect, it, vi } from "vitest";
import extension from "../src/index.ts";
import type { DiscoveryDeps, RpcMessage, RpcSocket, SocketFactory } from "../src/types.ts";

/** A socket that opens itself and answers initialize + configurable tool calls. */
class AutoSocket implements RpcSocket {
	private messageCb?: (data: string) => void;
	private closeCb?: () => void;
	toolContent: unknown = [{ type: "text", text: "ok" }];
	diagnostics: RpcMessage["result"] = { content: [] };

	send(data: string): void {
		const frame = JSON.parse(data) as RpcMessage;
		if (frame.method === "initialize") {
			queueMicrotask(() => this.messageCb?.(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} })));
		} else if (frame.method === "tools/call") {
			const name = (frame.params as { name: string }).name;
			const result =
				name === "getDiagnostics" ? this.diagnostics : { content: this.toolContent };
			queueMicrotask(() => this.messageCb?.(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })));
		}
	}
	close(): void {}
	onOpen(cb: () => void): void {
		queueMicrotask(cb);
	}
	onMessage(cb: (data: string) => void): void {
		this.messageCb = cb;
	}
	onClose(cb: () => void): void {
		this.closeCb = cb;
	}
	onError(): void {}
	fireClose(): void {
		this.closeCb?.();
	}
	push(msg: RpcMessage): void {
		this.messageCb?.(JSON.stringify(msg));
	}
}

function fakeDiscovery(): DiscoveryDeps {
	const dir = "/home/u/.claude/ide";
	const files: Record<string, string> = {
		[`${dir}/900.lock`]: JSON.stringify({ pid: 1, workspaceFolders: ["/repo"], ideName: "VS Code", transport: "ws", authToken: "t" }),
	};
	return {
		readdir: async () => ["900.lock"],
		readFile: async (p) => files[p] ?? Promise.reject(new Error("no")),
		stat: async () => ({ mtimeMs: 1 }),
		isPidAlive: () => true,
		probeTcp: async () => true,
		homedir: () => "/home/u",
		env: () => undefined,
		cwd: () => "/repo",
	};
}

interface Harness {
	handlers: Map<string, (event: any, ctx: any) => Promise<void> | void>;
	tools: Map<string, any>;
	commands: Map<string, any>;
	ctx: any;
	socket: AutoSocket;
	activeTools(): string[];
}

function makeHarness(): Harness {
	const handlers = new Map<string, any>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	let activeTools: string[] = [];
	const socket = new AutoSocket();
	const factory: SocketFactory = () => socket;
	const status = new Map<string, string | undefined>();
	let editorText = "";
	const ctx = {
		hasUI: true,
		cwd: "/repo",
		ui: {
			setStatus: (k: string, t: string | undefined) => status.set(k, t),
			notify: vi.fn(),
			select: async () => "Never mind",
			getEditorText: () => editorText,
			setEditorText: (t: string) => {
				editorText = t;
			},
		},
		_status: status,
		get editorText() {
			return editorText;
		},
	};
	const pi = {
		on: (event: string, handler: any) => handlers.set(event, handler),
		registerTool: (t: any) => {
			tools.set(t.name, t);
			activeTools = [...new Set([...activeTools, t.name])];
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = [...names];
		},
		registerCommand: (n: string, o: any) => commands.set(n, o),
	};
	extension(pi as any, { discovery: fakeDiscovery(), socketFactory: factory, pid: 4242 });
	return { handlers, tools, commands, ctx, socket, activeTools: () => [...activeTools] };
}

describe("pi-ide extension", () => {
	it("registers the tools and command", () => {
		const h = makeHarness();
		expect([...h.tools.keys()]).toEqual(expect.arrayContaining(["ide_diagnostics", "ide_execute", "ide_workspace", "ide_git", "ide_project", "ide_lsp", "ide_vscode"]));
		expect(h.commands.has("ide")).toBe(true);
		expect(h.activeTools()).not.toContain("ide_diagnostics");
		expect(h.activeTools()).not.toContain("ide_execute");
	});

	it("connects on session_start and answers ide_diagnostics", async () => {
		const h = makeHarness();
		h.socket.diagnostics = {
			content: [{ type: "text", text: JSON.stringify({ uri: "file:///repo/a.ts", diagnostics: [{ message: "boom", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }] }) }],
		};
		await h.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, h.ctx);
		expect(h.activeTools()).toEqual(expect.arrayContaining(["ide_diagnostics", "ide_execute"]));

		const tool = h.tools.get("ide_diagnostics");
		const result = await tool.execute("id", { path: "/repo/a.ts" }, undefined, undefined, h.ctx);
		expect(result.content[0].text).toContain("boom");
	});

	it("deactivates editor tools when the bridge closes", async () => {
		const h = makeHarness();
		await h.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, h.ctx);

		h.socket.fireClose();

		expect(h.activeTools()).not.toContain("ide_diagnostics");
		expect(h.activeTools()).not.toContain("ide_execute");
		expect(h.ctx._status.get("ide")).toBeUndefined();
	});

	it("inserts an at-mention into the editor", async () => {
		const h = makeHarness();
		await h.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, h.ctx);
		h.socket.push({ jsonrpc: "2.0", method: "at_mentioned", params: { filePath: "/repo/src/x.ts", lineStart: 2, lineEnd: 4 } });
		expect(h.ctx.editorText).toBe("@src/x.ts#L3-5 ");
	});

	it("reports newly introduced diagnostics after an edit", async () => {
		const h = makeHarness();
		await h.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, h.ctx);

		// Baseline: no diagnostics before the edit.
		h.socket.diagnostics = { content: [{ type: "text", text: JSON.stringify({ uri: "file:///repo/a.ts", diagnostics: [] }) }] };
		await h.handlers.get("tool_call")?.({ type: "tool_call", toolName: "edit", input: { path: "/repo/a.ts" } }, h.ctx);

		// After: one new diagnostic.
		h.socket.diagnostics = {
			content: [{ type: "text", text: JSON.stringify({ uri: "file:///repo/a.ts", diagnostics: [{ message: "new problem", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } } }] }) }],
		};
		await h.handlers.get("tool_result")?.({ type: "tool_result", toolName: "edit", isError: false, input: { path: "/repo/a.ts" } }, h.ctx);

		expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("new problem"), "warning");
	});
});
