import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceFs } from "./host.js";
import { resolveInWorkspace } from "./workspace.js";

const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGES = 1_000;
const MAX_PREVIEW_EDITS = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT = 20_000;

export type LspOperation = "workspace_symbols" | "document_symbols" | "references" | "format" | "rename" | "code_actions";

export interface LspConnectionConfig {
	command?: string;
	args?: string[];
	socketHost?: string;
	socketPort?: number;
	languageId?: string;
	initializationOptions?: unknown;
	timeoutMs?: number;
}

export interface LspOperationRequest extends LspConnectionConfig {
	operation: LspOperation;
	path?: string;
	query?: string;
	line?: number;
	column?: number;
	endLine?: number;
	endColumn?: number;
	newName?: string;
	includeDeclaration?: boolean;
	tabSize?: number;
	insertSpaces?: boolean;
}

export interface LspTransport {
	write(data: Buffer): void;
	onData(cb: (data: Buffer) => void): void;
	onClose(cb: () => void): void;
	onError(cb: (error: Error) => void): void;
	close(): void;
}

export type LspTransportFactory = (config: LspConnectionConfig, cwd: string) => Promise<LspTransport>;

type JsonRpcMessage = {
	jsonrpc: "2.0";
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
};

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout };

export const nodeLspTransportFactory: LspTransportFactory = async (config, cwd) => {
	if (config.command && config.socketPort !== undefined) throw new Error("Choose either stdio or socket LSP transport, not both.");
	if (config.command) {
		const name = basename(config.command).toLowerCase().replace(/\.exe$/, "");
		if (["sh", "bash", "zsh", "fish", "cmd", "powershell", "pwsh", "npm", "npx", "pnpm", "yarn", "bun", "corepack", "pip", "pip3"].includes(name)) {
			throw new Error("LSP stdio command must be a language-server executable, not a shell, package manager, or installer.");
		}
		const child = spawn(config.command, config.args ?? [], { cwd, shell: false, stdio: ["pipe", "pipe", "pipe"] });
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
		child.stderr.resume();
		return {
			write: (data) => child.stdin.write(data),
			onData: (cb) => child.stdout.on("data", cb),
			onClose: (cb) => child.on("close", cb),
			onError: (cb) => child.on("error", cb),
			close: () => {
				child.stdin.end();
				child.kill("SIGTERM");
			},
		};
	}
	if (config.socketPort !== undefined) {
		const host = config.socketHost ?? "127.0.0.1";
		if (!Number.isInteger(config.socketPort) || config.socketPort <= 0 || config.socketPort > 65535) throw new Error("Invalid LSP socket port.");
		const socket = createConnection({ host, port: config.socketPort });
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		return {
			write: (data) => socket.write(data),
			onData: (cb) => socket.on("data", cb),
			onClose: (cb) => socket.on("close", cb),
			onError: (cb) => socket.on("error", cb),
			close: () => socket.destroy(),
		};
	}
	throw new Error("Configure an LSP stdio command or an explicit socketPort.");
};

function frame(message: JsonRpcMessage): Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	if (body.length > MAX_MESSAGE_BYTES) throw new Error("Outgoing LSP message exceeds the 4 MiB cap.");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

export class LspClient {
	private transport?: LspTransport;
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private messageCount = 0;
	private readonly pending = new Map<number, Pending>();
	private closed = false;

	constructor(
		private readonly config: LspConnectionConfig,
		private readonly root: string,
		private readonly makeTransport: LspTransportFactory = nodeLspTransportFactory,
	) {}

	async connect(): Promise<void> {
		this.transport = await this.makeTransport(this.config, this.root);
		this.transport.onData((data) => this.receive(data));
		this.transport.onClose(() => this.failAll(new Error("LSP connection closed")));
		this.transport.onError((error) => this.failAll(error));
		await this.request("initialize", {
			processId: process.pid,
			rootUri: pathToFileURL(this.root).href,
			workspaceFolders: [{ uri: pathToFileURL(this.root).href, name: basename(this.root) }],
			capabilities: {
				workspace: { symbol: {} },
				textDocument: {
					documentSymbol: {},
					references: {},
					formatting: {},
					rename: { prepareSupport: false },
					codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["", "quickfix", "refactor", "source"] } } },
				},
			},
			initializationOptions: this.config.initializationOptions,
		});
		this.notify("initialized", {});
	}

	request(method: string, params: unknown): Promise<unknown> {
		if (this.closed || !this.transport) return Promise.reject(new Error("LSP client is not connected"));
		if (this.pending.size >= 100) return Promise.reject(new Error("Too many pending LSP requests"));
		const id = this.nextId++;
		const timeout = Math.min(Math.max(this.config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT, 100), 120_000);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`LSP request timed out after ${timeout}ms: ${method}`));
			}, timeout);
			this.pending.set(id, { resolve, reject, timer });
			this.transport?.write(frame({ jsonrpc: "2.0", id, method, params }));
		});
	}

	notify(method: string, params: unknown): void {
		if (!this.closed) this.transport?.write(frame({ jsonrpc: "2.0", method, params }));
	}
	async shutdown(): Promise<void> {
		if (this.closed) return;
		try {
			await this.request("shutdown", null);
		} catch {
			// A server may close as part of shutdown; cleanup still continues.
		}
		this.close();
	}

	close(): void {
		if (this.closed) return;
		this.notify("exit", null);
		this.closed = true;
		this.transport?.close();
		this.failAll(new Error("LSP client closed"));
	}

	private receive(chunk: Buffer): void {
		if (this.closed) return;
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (true) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) {
				if (this.buffer.length > 16_384) this.failAll(new Error("LSP header exceeds limit"));
				return;
			}
			const headers = this.buffer.subarray(0, headerEnd).toString("ascii");
			const lengthMatch = /(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(headers);
			if (!lengthMatch) {
				this.failAll(new Error("LSP frame lacks Content-Length"));
				return;
			}
			const length = Number(lengthMatch[1]);
			if (length > MAX_MESSAGE_BYTES) {
				this.failAll(new Error("Incoming LSP message exceeds the 4 MiB cap"));
				return;
			}
			const total = headerEnd + 4 + length;
			if (this.buffer.length < total) return;
			const body = this.buffer.subarray(headerEnd + 4, total);
			this.buffer = this.buffer.subarray(total);
			if (++this.messageCount > MAX_MESSAGES) {
				this.failAll(new Error("LSP session exceeded the 1000-message cap"));
				return;
			}
			try {
				this.dispatch(JSON.parse(body.toString("utf8")) as JsonRpcMessage);
			} catch {
				this.failAll(new Error("Invalid JSON in LSP response"));
				return;
			}
		}
	}

	private dispatch(message: JsonRpcMessage): void {
		if (typeof message.id === "number" && !message.method) {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			clearTimeout(pending.timer);
			if (message.error) pending.reject(new Error(message.error.message));
			else pending.resolve(message.result);
			return;
		}
		if (message.method && message.id !== undefined) {
			const configurationItems = (message.params as { items?: unknown[] } | undefined)?.items;
			const result = message.method === "workspace/configuration" ? configurationItems?.map(() => null) ?? [] : null;
			this.transport?.write(frame({ jsonrpc: "2.0", id: message.id, result }));
		}
	}

	private failAll(error: Error): void {
		const shouldClose = !this.closed;
		this.closed = true;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		if (shouldClose) this.transport?.close();
	}
}

interface LspRange {
	start: { line: number; character: number };
	end: { line: number; character: number };
}

export interface EditPreview {
	uri: string;
	range?: LspRange;
	newText: string;
}

function previewWorkspaceEdit(edit: unknown): { edits: EditPreview[]; truncated: boolean } {
	const output: EditPreview[] = [];
	const value = (edit ?? {}) as {
		changes?: Record<string, Array<{ range?: LspRange; newText?: unknown }>>;
		documentChanges?: Array<{ textDocument?: { uri?: unknown }; edits?: Array<{ range?: LspRange; newText?: unknown }> }>;
	};
	for (const [uri, edits] of Object.entries(value.changes ?? {})) {
		for (const item of edits) if (typeof item.newText === "string") output.push({ uri, range: item.range, newText: item.newText });
	}
	for (const change of value.documentChanges ?? []) {
		if (typeof change.textDocument?.uri !== "string") continue;
		for (const item of change.edits ?? []) if (typeof item.newText === "string") output.push({ uri: change.textDocument.uri, range: item.range, newText: item.newText });
	}
	return { edits: output.slice(0, MAX_PREVIEW_EDITS), truncated: output.length > MAX_PREVIEW_EDITS };
}

function position(line = 1, column = 1): { line: number; character: number } {
	return { line: Math.max(0, line - 1), character: Math.max(0, column - 1) };
}

async function openSavedDocument(client: LspClient, fs: WorkspaceFs, root: string, request: LspOperationRequest): Promise<{ uri: string; text: string }> {
	if (!request.path) throw new Error(`A saved file path is required for ${request.operation}.`);
	const path = resolveInWorkspace(root, request.path);
	const metadata = await fs.stat(path);
	if (!metadata.isFile()) throw new Error("LSP document path must be a saved file.");
	if (metadata.size > MAX_FILE_BYTES) throw new Error("Saved file exceeds the 2 MiB LSP limit.");
	const text = await fs.readFile(path);
	const uri = pathToFileURL(path).href;
	client.notify("textDocument/didOpen", { textDocument: { uri, languageId: request.languageId ?? "plaintext", version: 1, text } });
	return { uri, text };
}

export async function runLspOperation(client: LspClient, fs: WorkspaceFs, root: string, request: LspOperationRequest): Promise<unknown> {
	if (request.operation === "workspace_symbols") {
		return client.request("workspace/symbol", { query: request.query ?? "" });
	}
	const document = await openSavedDocument(client, fs, root, request);
	const textDocument = { uri: document.uri };
	switch (request.operation) {
		case "document_symbols":
			return client.request("textDocument/documentSymbol", { textDocument });
		case "references":
			return client.request("textDocument/references", {
				textDocument,
				position: position(request.line, request.column),
				context: { includeDeclaration: request.includeDeclaration ?? true },
			});
		case "format": {
			const edits = await client.request("textDocument/formatting", {
				textDocument,
				options: { tabSize: request.tabSize ?? 2, insertSpaces: request.insertSpaces ?? true },
			});
			return previewWorkspaceEdit({ changes: { [document.uri]: Array.isArray(edits) ? edits : [] } });
		}
		case "rename": {
			if (!request.newName?.trim()) throw new Error("A non-empty newName is required.");
			const edit = await client.request("textDocument/rename", { textDocument, position: position(request.line, request.column), newName: request.newName });
			return previewWorkspaceEdit(edit);
		}
		case "code_actions": {
			const actions = await client.request("textDocument/codeAction", {
				textDocument,
				range: { start: position(request.line, request.column), end: position(request.endLine ?? request.line, request.endColumn ?? request.column) },
				context: { diagnostics: [] },
			});
			return (Array.isArray(actions) ? actions : []).slice(0, 100).map((raw) => {
				const action = raw as { title?: unknown; kind?: unknown; isPreferred?: unknown; edit?: unknown; command?: unknown };
				return {
					title: action.title,
					kind: action.kind,
					isPreferred: action.isPreferred === true,
					editPreview: action.edit ? previewWorkspaceEdit(action.edit) : undefined,
					hasCommand: action.command !== undefined,
				};
			});
		}
		default:
			throw new Error(`Unsupported LSP operation: ${String(request.operation)}`);
	}
}

export class LspManager {
	private readonly clients = new Set<LspClient>();

	constructor(private readonly factory: LspTransportFactory = nodeLspTransportFactory) {}

	async execute(fs: WorkspaceFs, root: string, request: LspOperationRequest): Promise<unknown> {
		const client = new LspClient(request, root, this.factory);
		this.clients.add(client);
		try {
			await client.connect();
			return await runLspOperation(client, fs, root, request);
		} finally {
			await client.shutdown();
			this.clients.delete(client);
		}
	}

	close(): void {
		for (const client of this.clients) client.close();
		this.clients.clear();
	}
}
