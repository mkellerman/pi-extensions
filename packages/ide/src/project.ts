import { basename, resolve } from "node:path";
import type { CommandResult, CommandRunner, OwnedProcess, OwnedProcessManager, WorkspaceFs } from "./host.js";
import { resolveInWorkspace } from "./workspace.js";

export interface ProjectInfo {
	root: string;
	kind: "node" | "python" | "rust" | "go" | "java" | "unknown";
	manifest?: string;
	name?: string;
	scripts: Record<string, string>;
}

const MANIFESTS: Array<{ name: string; kind: ProjectInfo["kind"] }> = [
	{ name: "package.json", kind: "node" },
	{ name: "pyproject.toml", kind: "python" },
	{ name: "Cargo.toml", kind: "rust" },
	{ name: "go.mod", kind: "go" },
	{ name: "pom.xml", kind: "java" },
	{ name: "build.gradle", kind: "java" },
	{ name: "build.gradle.kts", kind: "java" },
];

async function readable(fs: WorkspaceFs, path: string): Promise<string | undefined> {
	try {
		return await fs.readFile(path);
	} catch {
		return undefined;
	}
}

export async function detectProject(fs: WorkspaceFs, root: string, path = "."): Promise<ProjectInfo> {
	const projectRoot = resolveInWorkspace(root, path);
	for (const candidate of MANIFESTS) {
		const body = await readable(fs, resolve(projectRoot, candidate.name));
		if (body === undefined) continue;
		if (candidate.kind === "node") {
			try {
				const parsed = JSON.parse(body) as { name?: unknown; scripts?: unknown };
				const scripts: Record<string, string> = {};
				if (parsed.scripts && typeof parsed.scripts === "object") {
					for (const [name, command] of Object.entries(parsed.scripts)) {
						if (typeof command === "string") scripts[name] = command;
					}
				}
				return {
					root: projectRoot,
					kind: "node",
					manifest: candidate.name,
					name: typeof parsed.name === "string" ? parsed.name : basename(projectRoot),
					scripts,
				};
			} catch {
				throw new Error(`Invalid package.json at ${projectRoot}`);
			}
		}
		return { root: projectRoot, kind: candidate.kind, manifest: candidate.name, name: basename(projectRoot), scripts: {} };
	}
	return { root: projectRoot, kind: "unknown", name: basename(projectRoot), scripts: {} };
}

const INSTALL_COMMAND = /(?:^|[;&|]\s*)(?:(?:npm|pnpm|yarn|bun|pip|pip3|poetry|cargo)\s+(?:i|install|add|remove|uninstall|update|exec|dlx)|npx)(?:\s|$)/i;
const FORBIDDEN_EXECUTABLES = new Set(["sh", "bash", "zsh", "fish", "cmd", "powershell", "pwsh", "npm", "npx", "pnpm", "yarn", "bun", "corepack", "pip", "pip3"]);

function validateScript(project: ProjectInfo, script: string): string {
	const command = project.scripts[script];
	if (!command) throw new Error(`No declared Node script named '${script}'.`);
	if (INSTALL_COMMAND.test(command.trim())) throw new Error("Dependency installation scripts are outside the ide_project boundary.");
	return command;
}

function validateGenericExecutable(executable: string): void {
	const name = basename(executable).toLowerCase().replace(/\.exe$/, "");
	if (FORBIDDEN_EXECUTABLES.has(name)) throw new Error(`Generic execution does not permit shell or package-manager executable '${name}'.`);
	if (!/^[a-zA-Z0-9_./\\:+-]+$/.test(executable)) throw new Error("Executable contains unsupported characters.");
}

export function declaredScriptArgv(project: ProjectInfo, script: string, extraArgs: string[] = []): [string, string[]] {
	if (project.kind !== "node") throw new Error("Declared scripts are currently supported for Node package.json projects only.");
	validateScript(project, script);
	return ["npm", ["run", script, ...(extraArgs.length ? ["--", ...extraArgs] : [])]];
}

export async function runProjectScript(
	runner: CommandRunner,
	project: ProjectInfo,
	script: string,
	extraArgs: string[] = [],
	timeoutMs = 120_000,
): Promise<CommandResult> {
	const [executable, args] = declaredScriptArgv(project, script, extraArgs);
	return runner.run(executable, args, { cwd: project.root, timeoutMs: Math.min(Math.max(timeoutMs, 1_000), 600_000) });
}

export async function runGeneric(
	runner: CommandRunner,
	root: string,
	executable: string,
	args: string[] = [],
	timeoutMs = 120_000,
): Promise<CommandResult> {
	validateGenericExecutable(executable);
	return runner.run(executable, args, { cwd: root, timeoutMs: Math.min(Math.max(timeoutMs, 1_000), 600_000) });
}

export function startProjectScript(manager: OwnedProcessManager, project: ProjectInfo, script: string, extraArgs: string[] = []): OwnedProcess {
	const [executable, args] = declaredScriptArgv(project, script, extraArgs);
	return manager.start(executable, args, project.root);
}

export function startGeneric(manager: OwnedProcessManager, root: string, executable: string, args: string[] = []): OwnedProcess {
	validateGenericExecutable(executable);
	return manager.start(executable, args, root);
}

export function detectPorts(process: OwnedProcess): number[] {
	const ports = new Set<number>();
	const text = `${process.stdout}\n${process.stderr}`;
	for (const match of text.matchAll(/(?:https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\])?:?|\bport\s+)(\d{2,5})\b/gi)) {
		const port = Number(match[1]);
		if (port > 0 && port <= 65535) ports.add(port);
	}
	return [...ports].sort((a, b) => a - b);
}
