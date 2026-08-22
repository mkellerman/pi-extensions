import { describe, expect, it } from "vitest";
import type { WorkspaceFs } from "../src/host.ts";
import { LspManager, type LspTransport, type LspTransportFactory } from "../src/lsp.ts";

interface Message {
	jsonrpc: "2.0";
	id?: number;
	method?: string;
	params?: any;
	result?: unknown;
}

function encode(message: Message): Buffer {
	const body = Buffer.from(JSON.stringify(message));
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

function decode(frame: Buffer): Message {
	const separator = frame.indexOf("\r\n\r\n");
	return JSON.parse(frame.subarray(separator + 4).toString("utf8")) as Message;
}

class FakeTransport implements LspTransport {
	messages: Message[] = [];
	closed = false;
	private data?: (chunk: Buffer) => void;

	constructor(private readonly responses: Record<string, unknown>) {}

	write(data: Buffer): void {
		const message = decode(data);
		this.messages.push(message);
		if (message.id === undefined || !message.method) return;
		const response = encode({ jsonrpc: "2.0", id: message.id, result: this.responses[message.method] });
		queueMicrotask(() => {
			const split = Math.floor(response.length / 2);
			this.data?.(response.subarray(0, split));
			this.data?.(response.subarray(split));
		});
	}
	onData(cb: (data: Buffer) => void): void { this.data = cb; }
	onClose(_cb: () => void): void {}
	onError(_cb: (error: Error) => void): void {}
	close(): void { this.closed = true; }
}

function savedFs(): WorkspaceFs {
	return {
		readFile: async (path) => path.endsWith("a.ts") ? "const oldName = 1;\n" : Promise.reject(new Error("ENOENT")),
		readdir: async () => [],
		stat: async () => ({ size: 19, mtimeMs: 1, isFile: () => true, isDirectory: () => false }),
		watch: () => ({ close() {} }),
	};
}

function factoryFor(responses: Record<string, unknown>): { factory: LspTransportFactory; transports: FakeTransport[] } {
	const transports: FakeTransport[] = [];
	return {
		transports,
		factory: async () => {
			const transport = new FakeTransport({ initialize: { capabilities: {} }, ...responses });
			transports.push(transport);
			return transport;
		},
	};
}

describe("independent LSP client", () => {
	it("uses Content-Length framing, opens saved files, and previews formatting edits", async () => {
		const fake = factoryFor({
			"textDocument/formatting": [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "formatted" }],
		});
		const manager = new LspManager(fake.factory);
		const result = await manager.execute(savedFs(), "/repo", {
			operation: "format",
			command: "typescript-language-server",
			path: "a.ts",
			languageId: "typescript",
		});
		expect(result).toEqual({
			edits: [{ uri: "file:///repo/a.ts", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "formatted" }],
			truncated: false,
		});
		const methods = fake.transports[0]?.messages.map((message) => message.method);
		expect(methods).toEqual(["initialize", "initialized", "textDocument/didOpen", "textDocument/formatting", "shutdown", "exit"]);
		expect(fake.transports[0]?.messages.find((message) => message.method === "textDocument/didOpen")?.params.textDocument.text).toContain("oldName");
		expect(fake.transports[0]?.closed).toBe(true);
	});

	it("returns rename and code-action edit previews without applying changes", async () => {
		const rename = factoryFor({
			"textDocument/rename": { changes: { "file:///repo/a.ts": [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } }, newText: "newName" }] } },
		});
		const manager = new LspManager(rename.factory);
		const preview = await manager.execute(savedFs(), "/repo", {
			operation: "rename",
			socketPort: 9000,
			path: "a.ts",
			line: 1,
			column: 7,
			newName: "newName",
		});
		expect(preview).toMatchObject({ edits: [{ uri: "file:///repo/a.ts", newText: "newName" }] });

		const actions = factoryFor({
			"textDocument/codeAction": [{ title: "Fix", kind: "quickfix", command: { command: "not.executed" }, edit: { changes: { "file:///repo/a.ts": [{ newText: "fixed" }] } } }],
		});
		const actionResult = await new LspManager(actions.factory).execute(savedFs(), "/repo", { operation: "code_actions", socketPort: 9000, path: "a.ts" });
		expect(actionResult).toEqual([{ title: "Fix", kind: "quickfix", isPreferred: false, editPreview: { edits: [{ uri: "file:///repo/a.ts", newText: "fixed" }], truncated: false }, hasCommand: true }]);
		expect(actions.transports[0]?.messages.some((message) => message.method === "workspace/executeCommand")).toBe(false);
	});

	it("rejects unsaved/out-of-workspace document requests", async () => {
		const fake = factoryFor({});
		await expect(new LspManager(fake.factory).execute(savedFs(), "/repo", { operation: "document_symbols", socketPort: 9000, path: "../outside.ts" })).rejects.toThrow(/outside/);
	});
});
