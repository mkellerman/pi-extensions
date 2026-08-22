import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type GitAction, MUTATING_GIT_ACTIONS, runGit } from "./git.js";
import { type CommandResult, type CommandRunner, nodeCommandRunner, nodeWorkspaceFs, OwnedProcessManager, type WorkspaceFs } from "./host.js";
import { LspManager, type LspTransportFactory } from "./lsp.js";
import {
	declaredScriptArgv,
	detectPorts,
	detectProject,
	runGeneric,
	runProjectScript,
	startGeneric,
	startProjectScript,
} from "./project.js";
import { detectVsCodeCli, runVsCode } from "./vscode.js";
import { inspectPath, listWorkspace, resolveInWorkspace, WorkspaceWatcher } from "./workspace.js";

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

function jsonResult(value: unknown) {
	return textResult(JSON.stringify(value, null, 2));
}

function commandResult(source: string, result: CommandResult) {
	return jsonResult({
		source,
		argv: result.argv,
		cwd: result.cwd,
		exitCode: result.exitCode,
		signal: result.signal,
		timedOut: result.timedOut,
		truncated: result.truncated,
		stdout: result.stdout,
		stderr: result.stderr,
	});
}

async function confirmed(ctx: any, title: string, detail: string): Promise<boolean> {
	if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") return false;
	return ctx.ui.confirm(title, detail);
}

const action = (values: string[]): any => Type.Union(values.map((value) => Type.Literal(value)) as any);

export interface HostToolDeps {
	fs?: WorkspaceFs;
	runner?: CommandRunner;
	processes?: OwnedProcessManager;
	lspFactory?: LspTransportFactory;
	env?: (name: string) => string | undefined;
}

export class HostToolRuntime {
	private readonly watchers = new Map<string, WorkspaceWatcher>();
	readonly fs: WorkspaceFs;
	readonly runner: CommandRunner;
	readonly processes: OwnedProcessManager;
	readonly lsp: LspManager;
	readonly env: (name: string) => string | undefined;

	constructor(deps: HostToolDeps = {}) {
		this.fs = deps.fs ?? nodeWorkspaceFs;
		this.runner = deps.runner ?? nodeCommandRunner;
		this.processes = deps.processes ?? new OwnedProcessManager();
		this.lsp = new LspManager(deps.lspFactory);
		this.env = deps.env ?? ((name) => process.env[name]);
	}

	watcher(root: string): WorkspaceWatcher {
		let watcher = this.watchers.get(root);
		if (!watcher) {
			watcher = new WorkspaceWatcher(this.fs, root);
			this.watchers.set(root, watcher);
		}
		return watcher;
	}

	close(): void {
		for (const watcher of this.watchers.values()) watcher.close();
		this.watchers.clear();
		this.lsp.close();
		this.processes.stopAll();
	}
}

export function registerHostTools(pi: ExtensionAPI, deps: HostToolDeps = {}): HostToolRuntime {
	const runtime = new HostToolRuntime(deps);

	pi.registerTool({
		name: "ide_workspace",
		label: "Project workspace",
		description:
			"Inspect saved project files and manage explicit filesystem watches. This reports project filesystem state, not unsaved buffers or authoritative VS Code state. Generic file reading remains available through pi's read tool.",
		promptSnippet: "Inspect saved project workspace state",
		parameters: Type.Object({
			action: action(["inspect", "list", "watch", "unwatch", "changes"]),
			path: Type.Optional(Type.String()),
			watchId: Type.Optional(Type.String()),
			recursive: Type.Optional(Type.Boolean()),
			depth: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
			after: Type.Optional(Type.Number()),
			includeHidden: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const root = ctx.cwd;
				switch (params.action) {
					case "inspect":
						return jsonResult({ source: "project_filesystem", savedFilesOnly: true, root, entry: await inspectPath(runtime.fs, root, params.path) });
					case "list":
						return jsonResult({ source: "project_filesystem", savedFilesOnly: true, root, ...(await listWorkspace(runtime.fs, root, params)) });
					case "watch": {
						const watchId = runtime.watcher(root).start(params.path, params.recursive ?? true);
						return jsonResult({ source: "project_filesystem_watcher", savedFilesOnly: true, watchId, eventLimit: 500 });
					}
					case "unwatch":
						return jsonResult({ source: "project_filesystem_watcher", stopped: params.watchId ? runtime.watcher(root).stop(params.watchId) : false });
					case "changes":
						return jsonResult({ source: "project_filesystem_watcher", savedFilesOnly: true, ...runtime.watcher(root).changes(params.after, params.limit) });
				}
				return textResult(`Unsupported ide_workspace action: ${String(params.action)}`);
			} catch (error) {
				return textResult(`ide_workspace failed: ${(error as Error).message}`);
			}
		},
	});

	pi.registerTool({
		name: "ide_git",
		label: "Project Git",
		description:
			"Inspect Git or perform guarded stage, commit, branch, and conflict operations. Git results are repository state, not authoritative VS Code SCM view state. Mutations require interactive confirmation.",
		promptSnippet: "Inspect or safely operate project Git state",
		parameters: Type.Object({
			action: action(["status", "diff", "log", "branches", "conflicts", "stage", "commit", "create_branch", "switch_branch", "conflict_take", "abort_operation"]),
			paths: Type.Optional(Type.Array(Type.String(), { maxItems: 200 })),
			message: Type.Optional(Type.String()),
			branch: Type.Optional(Type.String()),
			staged: Type.Optional(Type.Boolean()),
			limit: Type.Optional(Type.Number()),
			side: Type.Optional(action(["ours", "theirs"])),
			operation: Type.Optional(action(["merge", "rebase", "cherry-pick"])),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				if (MUTATING_GIT_ACTIONS.has(params.action as GitAction)) {
					const ok = await confirmed(ctx, "Run Git mutation?", `${params.action} in ${ctx.cwd}\n${JSON.stringify(params)}`);
					if (!ok) return textResult("Git mutation refused: interactive confirmation is required.");
				}
				return commandResult("project_git", await runGit(runtime.runner, ctx.cwd, params as any));
			} catch (error) {
				return textResult(`ide_git failed: ${(error as Error).message}`);
			}
		},
	});

	pi.registerTool({
		name: "ide_project",
		label: "Project scripts",
		description:
			"Detect common saved-file project manifests; run declared Node scripts or a separately confirmed executable+argv; and manage extension-owned dev processes. These are not VS Code tasks or integrated terminals. Dependency installation is unsupported.",
		promptSnippet: "Inspect projects and run compiler, lint, test, or dev processes",
		parameters: Type.Object({
			action: action(["detect", "scripts", "run_script", "run_executable", "start_script", "start_executable", "processes", "process_output", "ports", "stop_process"]),
			path: Type.Optional(Type.String()),
			script: Type.Optional(Type.String()),
			executable: Type.Optional(Type.String()),
			args: Type.Optional(Type.Array(Type.String(), { maxItems: 100 })),
			timeoutMs: Type.Optional(Type.Number()),
			processId: Type.Optional(Type.String()),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const root = resolveInWorkspace(ctx.cwd, params.path ?? ".");
				if (params.action === "processes") return jsonResult({ source: "pi_managed_processes", processes: runtime.processes.list() });
				if (params.action === "process_output" || params.action === "ports") {
					const process = runtime.processes.list().find((item) => item.id === params.processId);
					if (!process) return textResult("No extension-owned process with that id.");
					return jsonResult(params.action === "ports" ? { source: "pi_managed_process_output", processId: process.id, detectedPorts: detectPorts(process) } : { source: "pi_managed_process_output", process });
				}
				if (params.action === "stop_process") {
					if (!(await confirmed(ctx, "Stop Pi-managed process?", params.processId ?? "missing process id"))) return textResult("Process stop refused: interactive confirmation is required.");
					return jsonResult({ source: "pi_managed_processes", stopped: params.processId ? runtime.processes.stop(params.processId) : false });
				}
				const project = await detectProject(runtime.fs, ctx.cwd, params.path);
				if (params.action === "detect") return jsonResult({ source: "project_manifest", savedFilesOnly: true, project });
				if (params.action === "scripts") return jsonResult({ source: "project_manifest", savedFilesOnly: true, scripts: project.scripts });
				if (params.action === "run_script" || params.action === "start_script") {
					if (!params.script) throw new Error("A declared script name is required.");
					const argv = declaredScriptArgv(project, params.script, params.args);
					if (!(await confirmed(ctx, "Run declared project script?", JSON.stringify(argv)))) return textResult("Script execution refused: interactive confirmation is required.");
					if (params.action === "start_script") return jsonResult({ source: "pi_managed_processes", process: startProjectScript(runtime.processes, project, params.script, params.args) });
					return commandResult("project_script", await runProjectScript(runtime.runner, project, params.script, params.args, params.timeoutMs));
				}
				if (!params.executable) throw new Error("An explicit executable is required.");
				if (!(await confirmed(ctx, "Run explicit project executable?", JSON.stringify([params.executable, ...(params.args ?? [])])))) return textResult("Executable launch refused: interactive confirmation is required.");
				if (params.action === "start_executable") return jsonResult({ source: "pi_managed_processes", process: startGeneric(runtime.processes, root, params.executable, params.args) });
				return commandResult("project_executable", await runGeneric(runtime.runner, root, params.executable, params.args, params.timeoutMs));
			} catch (error) {
				return textResult(`ide_project failed: ${(error as Error).message}`);
			}
		},
	});

	pi.registerTool({
		name: "ide_lsp",
		label: "Independent project LSP",
		description:
			"Query an independent saved-file LSP over stdio or an explicitly configured socket for symbols, references, formatting, rename, and code actions. Formatting/rename/actions return edit previews and never apply them. Results may diverge from VS Code's LSP state.",
		promptSnippet: "Query an independent saved-file language server",
		parameters: Type.Object({
			operation: action(["workspace_symbols", "document_symbols", "references", "format", "rename", "code_actions"]),
			command: Type.Optional(Type.String()),
			args: Type.Optional(Type.Array(Type.String(), { maxItems: 100 })),
			socketHost: Type.Optional(Type.String()),
			socketPort: Type.Optional(Type.Number()),
			languageId: Type.Optional(Type.String()),
			initializationOptions: Type.Optional(Type.Any()),
			timeoutMs: Type.Optional(Type.Number()),
			path: Type.Optional(Type.String()),
			query: Type.Optional(Type.String()),
			line: Type.Optional(Type.Number()),
			column: Type.Optional(Type.Number()),
			endLine: Type.Optional(Type.Number()),
			endColumn: Type.Optional(Type.Number()),
			newName: Type.Optional(Type.String()),
			includeDeclaration: Type.Optional(Type.Boolean()),
			tabSize: Type.Optional(Type.Number()),
			insertSpaces: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const result = await runtime.lsp.execute(runtime.fs, ctx.cwd, params as any);
				return jsonResult({ source: "project_independent_lsp", savedFilesOnly: true, authoritativeVsCodeState: false, result });
			} catch (error) {
				return textResult(`ide_lsp failed: ${(error as Error).message}`);
			}
		},
	});

	pi.registerTool({
		name: "ide_vscode",
		label: "VS Code CLI",
		description:
			"Detect and use supported VS Code CLI launch/navigation/list-extension operations. URI dispatch is allowlisted and command: is rejected. CLI results are launch-time behavior, not connected editor state.",
		promptSnippet: "Use supported VS Code CLI operations",
		parameters: Type.Object({
			action: action(["detect", "version", "list_extensions", "open", "goto", "diff", "open_uri"]),
			path: Type.Optional(Type.String()),
			otherPath: Type.Optional(Type.String()),
			line: Type.Optional(Type.Number()),
			column: Type.Optional(Type.Number()),
			uri: Type.Optional(Type.String()),
			newWindow: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const capability = await detectVsCodeCli(runtime.runner, ctx.cwd, runtime.env("PI_IDE_VSCODE_CLI"));
				if (params.action === "detect") return jsonResult({ source: "vscode_cli", ...capability });
				if (!capability.available || !capability.executable) return textResult("VS Code CLI was not detected. Set PI_IDE_VSCODE_CLI to an explicit CLI path.");
				return commandResult("vscode_cli", await runVsCode(runtime.runner, ctx.cwd, capability.executable, params as any));
			} catch (error) {
				return textResult(`ide_vscode failed: ${(error as Error).message}`);
			}
		},
	});

	return runtime;
}
