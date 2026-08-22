/**
 * @mkellerman/pi-ide — connect pi to your editor.
 *
 * When pi starts inside a workspace an editor has open, this extension finds
 * that editor's local bridge, connects to it, and wires the two together:
 * selection and file-mention events flow from the editor into pi, and pi gains
 * tools to read live diagnostics and run code in the editor's context. It talks
 * the same on-disk-beacon + WebSocket protocol the editor extension already
 * serves, so no editor-side setup is needed beyond that extension being present.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	closeAllDiffTabs,
	connect,
	DiagnosticsTracker,
	getDiagnostics,
	type IdeConnection,
} from "./bridge.js";
import { formatMention, normalizeMention, normalizeSelection } from "./format.js";
import { type HostToolDeps, registerHostTools } from "./host-tools.js";
import { NOTIFY_AT_MENTION, NOTIFY_SELECTION, RPC_EXECUTE_CODE } from "./protocol.js";
import { systemDiscoveryDeps, wsSocketFactory } from "./system.js";
import type { Diagnostic, DiscoveryDeps, SocketFactory } from "./types.js";

const STATUS_KEY = "ide";
const EDITOR_TOOLS = ["ide_diagnostics", "ide_execute"] as const;

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

function describeDiagnostic(d: Diagnostic): string {
	const line = d.range ? `:${d.range.start.line + 1}:${d.range.start.character + 1}` : "";
	const source = d.source ? `[${d.source}] ` : "";
	return `${source}${d.message}${line}`;
}

function selectionStatus(filePath: string | undefined, lineStart: number | undefined, lineCount: number): string | undefined {
	if (!filePath || lineCount <= 0 || lineStart === undefined) return undefined;
	const base = filePath.split("/").pop() ?? filePath;
	const span = lineCount === 1 ? `L${lineStart}` : `L${lineStart}-${lineStart + lineCount - 1}`;
	return `${base} ${span}`;
}

export default function (
	pi: ExtensionAPI,
	deps?: { discovery?: DiscoveryDeps; socketFactory?: SocketFactory; pid?: number; host?: HostToolDeps },
) {
	const discovery = deps?.discovery ?? systemDiscoveryDeps;
	const socketFactory = deps?.socketFactory ?? wsSocketFactory;
	const pid = deps?.pid ?? process.pid;
	const hostTools = registerHostTools(pi, deps?.host);
	let connection: IdeConnection | undefined;
	let tracker: DiagnosticsTracker | undefined;
	const unsubscribes: Array<() => void> = [];

	function setEditorToolsActive(active: boolean): void {
		const current = pi.getActiveTools().filter((name) => !EDITOR_TOOLS.includes(name as (typeof EDITOR_TOOLS)[number]));
		pi.setActiveTools(active ? [...current, ...EDITOR_TOOLS] : current);
	}
	function teardown(): void {
		for (const off of unsubscribes.splice(0)) off();
		if (connection) {
			void closeAllDiffTabs(connection.client);
			connection.client.close();
		}
		connection = undefined;
		tracker = undefined;
		setEditorToolsActive(false);
	}

	function wireNotifications(ctx: ExtensionContext): void {
		if (!connection) return;
		const { client } = connection;

		unsubscribes.push(
			client.onClose(() => {
				if (connection?.client !== client) return;
				for (const off of unsubscribes.splice(0)) off();
				connection = undefined;
				tracker = undefined;
				setEditorToolsActive(false);
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}),
		);
		unsubscribes.push(
			client.onNotification(NOTIFY_SELECTION, (params) => {
				const sel = normalizeSelection(params);
				ctx.ui.setStatus(STATUS_KEY, selectionStatus(sel.filePath, sel.lineStart, sel.lineCount));
			}),
		);

		unsubscribes.push(
			client.onNotification(NOTIFY_AT_MENTION, (params) => {
				const mention = normalizeMention(params);
				if (!mention || !ctx.hasUI) return;
				const current = ctx.ui.getEditorText();
				const text = formatMention(mention, ctx.cwd, current.slice(-1) || undefined);
				ctx.ui.setEditorText(current + text);
			}),
		);
	}

	async function ensureConnected(ctx: ExtensionContext, announce: boolean): Promise<string | undefined> {
		if (connection?.client.isConnected) {
			setEditorToolsActive(true);
			return connection.endpoint.name;
		}
		teardown();
		try {
			connection = await connect(discovery, socketFactory, pid);
		} catch (error) {
			if (announce) return `Could not connect to the editor: ${(error as Error).message}`;
			return undefined;
		}
		if (!connection) return announce ? "No editor was found for this workspace." : undefined;
		tracker = new DiagnosticsTracker(connection.client);
		setEditorToolsActive(true);
		wireNotifications(ctx);
		ctx.ui.setStatus(STATUS_KEY, `${connection.endpoint.name} connected`);
		return connection.endpoint.name;
	}

	pi.on("session_start", async (_event, ctx) => {
		await ensureConnected(ctx, false);
	});

	pi.on("session_shutdown", async () => {
		teardown();
		hostTools.close();
	});

	// Snapshot a file's diagnostics before pi edits it, so we can report only
	// the problems the edit introduced.
	pi.on("tool_call", async (event) => {
		if (!tracker) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const path = event.input.path;
		if (typeof path === "string") await tracker.snapshot(path);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!tracker || event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const path = event.input.path;
		if (typeof path !== "string") return;
		const introduced = await tracker.since(path);
		if (introduced.length && ctx.hasUI) {
			const summary = introduced.slice(0, 3).map(describeDiagnostic).join("; ");
			const more = introduced.length > 3 ? ` (+${introduced.length - 3} more)` : "";
			ctx.ui.notify(`Editor reported ${introduced.length} new diagnostic(s): ${summary}${more}`, "warning");
		}
	});

	pi.registerTool({
		name: "ide_diagnostics",
		label: "Editor diagnostics",
		description:
			"Read current diagnostics (errors, warnings) from the connected editor. Pass a file path to scope to one file, or omit it for the whole workspace. Reflects the editor's live language-server state.",
		promptSnippet: "Read live diagnostics from the connected editor",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: "Absolute file path to scope diagnostics to. Omit for all files." })),
		}),
		async execute(_id, params) {
			if (!connection?.client.isConnected) return textResult("No editor is connected. Run /ide to connect.");
			const uri = params.path ? `file://${params.path}` : undefined;
			try {
				const diagnostics = await getDiagnostics(connection.client, uri);
				if (!diagnostics.length) return textResult("No diagnostics reported.");
				return textResult(diagnostics.map(describeDiagnostic).join("\n"));
			} catch (error) {
				return textResult(`Failed to read diagnostics: ${(error as Error).message}`);
			}
		},
	});

	pi.registerTool({
		name: "ide_execute",
		label: "Run in editor",
		description:
			"Execute code in the connected editor's runtime (for example a notebook or interactive kernel the editor hosts) and return its output. Only available when an editor is connected.",
		promptSnippet: "Execute code in the connected editor's runtime",
		parameters: Type.Object({
			code: Type.String({ description: "The code to execute in the editor's active runtime." }),
		}),
		async execute(_id, params) {
			if (!connection?.client.isConnected) return textResult("No editor is connected. Run /ide to connect.");
			try {
				const content = await connection.client.callTool(RPC_EXECUTE_CODE, { code: params.code });
				const text = Array.isArray(content)
					? content
							.filter((c): c is { text: string } => !!c && typeof c === "object" && "text" in c && typeof c.text === "string")
							.map((c) => c.text)
							.join("\n")
					: String(content);
				return textResult(text || "(no output)");
			} catch (error) {
				return textResult(`Execution failed: ${(error as Error).message}`);
			}
		},
	});

	pi.registerCommand("ide", {
		description: "Connect to, inspect, or disconnect the editor bridge",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("ide requires an interactive UI", "error");
				return;
			}
			if (connection?.client.isConnected) {
				const choice = await ctx.ui.select(`Connected to ${connection.endpoint.name}`, ["Reconnect", "Disconnect", "Never mind"]);
				if (choice === "Disconnect") {
					teardown();
					ctx.ui.setStatus(STATUS_KEY, undefined);
					ctx.ui.notify("Disconnected from the editor", "info");
					return;
				}
				if (choice !== "Reconnect") return;
				teardown();
			}
			const result = await ensureConnected(ctx, true);
			if (result && !connection) ctx.ui.notify(result, "warning");
			else if (connection) ctx.ui.notify(`Connected to ${connection.endpoint.name}`, "info");
		},
	});

	setEditorToolsActive(false);
}
