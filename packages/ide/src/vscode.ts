import type { CommandResult, CommandRunner } from "./host.js";
import { resolveInWorkspace } from "./workspace.js";

export type VsCodeAction = "detect" | "version" | "list_extensions" | "open" | "goto" | "diff" | "open_uri";

export interface VsCodeRequest {
	action: VsCodeAction;
	path?: string;
	otherPath?: string;
	line?: number;
	column?: number;
	uri?: string;
	newWindow?: boolean;
}

export interface VsCodeCapability {
	available: boolean;
	executable?: string;
	version?: string;
	supportedActions: VsCodeAction[];
	exclusions: string[];
}

const ACTIONS: VsCodeAction[] = ["detect", "version", "list_extensions", "open", "goto", "diff", "open_uri"];
const CLI_CANDIDATES = ["code", "code-insiders", "codium"];

export async function detectVsCodeCli(runner: CommandRunner, cwd: string, configured?: string): Promise<VsCodeCapability> {
	const candidates = configured ? [configured] : CLI_CANDIDATES;
	for (const candidate of candidates) {
		const executable = await runner.which(candidate);
		if (!executable) continue;
		try {
			const result = await runner.run(executable, ["--version"], { cwd, timeoutMs: 5_000, maxOutputBytes: 16_000 });
			if (result.exitCode === 0) {
				return {
					available: true,
					executable,
					version: result.stdout.trim().split("\n")[0],
					supportedActions: ACTIONS,
					exclusions: ["extension installation", "integrated terminal control", "task/debug launch", "command: URIs"],
				};
			}
		} catch {
			// Try the next known CLI name.
		}
	}
	return {
		available: false,
		supportedActions: ACTIONS,
		exclusions: ["extension installation", "integrated terminal control", "task/debug launch", "command: URIs"],
	};
}

export function validateVsCodeUri(uri: string): string {
	if (/^command:/i.test(uri)) throw new Error("command: URIs are explicitly unsupported.");
	if (/[\u0000-\u001f\u007f]/.test(uri)) throw new Error("URI contains control characters.");
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		throw new Error("A valid absolute URI is required.");
	}
	if (parsed.username || parsed.password) throw new Error("URIs containing credentials are unsupported.");
	if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
	if (parsed.protocol === "file:" && (!parsed.hostname || parsed.hostname === "localhost")) return parsed.href;
	if ((parsed.protocol === "vscode:" || parsed.protocol === "vscode-insiders:") && parsed.hostname === "file" && parsed.pathname !== "/") return parsed.href;
	if (parsed.protocol === "vscode-remote:" && parsed.hostname && parsed.pathname !== "/") return parsed.href;
	throw new Error(`URI scheme/target is not allowlisted: ${parsed.protocol}//${parsed.hostname}`);
}

export async function runVsCode(
	runner: CommandRunner,
	root: string,
	executable: string,
	request: VsCodeRequest,
): Promise<CommandResult> {
	let args: string[];
	switch (request.action) {
		case "version":
		case "detect":
			args = ["--version"];
			break;
		case "list_extensions":
			args = ["--list-extensions", "--show-versions"];
			break;
		case "open": {
			if (!request.path) throw new Error("A workspace path is required.");
			args = request.newWindow ? ["--new-window"] : ["--reuse-window"];
			args.push(resolveInWorkspace(root, request.path));
			break;
		}
		case "goto": {
			if (!request.path) throw new Error("A workspace path is required.");
			const line = Math.max(1, request.line ?? 1);
			const column = Math.max(1, request.column ?? 1);
			args = ["--reuse-window", "--goto", `${resolveInWorkspace(root, request.path)}:${line}:${column}`];
			break;
		}
		case "diff":
			if (!request.path || !request.otherPath) throw new Error("Two workspace paths are required for diff.");
			args = ["--reuse-window", "--diff", resolveInWorkspace(root, request.path), resolveInWorkspace(root, request.otherPath)];
			break;
		case "open_uri":
			if (!request.uri) throw new Error("A URI is required.");
			args = ["--open-url", validateVsCodeUri(request.uri)];
			break;
		default:
			throw new Error(`Unsupported VS Code CLI action: ${String(request.action)}`);
	}
	return runner.run(executable, args, { cwd: root, timeoutMs: 15_000, maxOutputBytes: 64_000 });
}
