import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { watch } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_OUTPUT_LIMIT = 256_000;

export interface CommandResult {
	argv: string[];
	cwd: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	truncated: boolean;
}

export interface RunOptions {
	cwd: string;
	timeoutMs?: number;
	maxOutputBytes?: number;
	env?: Record<string, string>;
}

export interface CommandRunner {
	run(executable: string, args: string[], options: RunOptions): Promise<CommandResult>;
	which(executable: string): Promise<string | undefined>;
}

function appendLimited(current: Buffer[], chunk: Buffer, state: { bytes: number; truncated: boolean }, limit: number): void {
	if (state.bytes >= limit) {
		state.truncated = true;
		return;
	}
	const remaining = limit - state.bytes;
	current.push(chunk.subarray(0, remaining));
	state.bytes += Math.min(chunk.length, remaining);
	if (chunk.length > remaining) state.truncated = true;
}

export const nodeCommandRunner: CommandRunner = {
	async run(executable, args, options) {
		const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_OUTPUT_LIMIT);
		return await new Promise<CommandResult>((resolveResult, reject) => {
			const child = spawn(executable, args, {
				cwd: options.cwd,
				env: { ...process.env, ...options.env },
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			const outputState = { bytes: 0, truncated: false };
			let timedOut = false;
			let settled = false;
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGTERM");
				setTimeout(() => child.kill("SIGKILL"), 1_000).unref();
			}, timeoutMs);
			child.stdout.on("data", (chunk: Buffer) => appendLimited(stdout, chunk, outputState, maxOutputBytes));
			child.stderr.on("data", (chunk: Buffer) => appendLimited(stderr, chunk, outputState, maxOutputBytes));
			child.once("error", (error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			});
			child.once("close", (exitCode, signal) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveResult({
					argv: [executable, ...args],
					cwd: options.cwd,
					exitCode,
					signal,
					stdout: Buffer.concat(stdout).toString("utf8"),
					stderr: Buffer.concat(stderr).toString("utf8"),
					timedOut,
					truncated: outputState.truncated,
				});
			});
		});
	},
	async which(executable) {
		if (executable.includes("/") || executable.includes("\\")) {
			try {
				await access(executable);
				return resolve(executable);
			} catch {
				return undefined;
			}
		}
		for (const dir of (process.env.PATH ?? "").split(delimiter)) {
			if (!dir) continue;
			const candidate = resolve(dir, executable);
			try {
				await access(candidate);
				return candidate;
			} catch {
				// Continue searching PATH.
			}
		}
		return undefined;
	},
};

export interface WorkspaceFs {
	readFile(path: string): Promise<string>;
	readdir(path: string, options?: { withFileTypes?: boolean }): Promise<Array<string | { name: string; isDirectory(): boolean; isFile(): boolean }>>;
	stat(path: string): Promise<{ size: number; mtimeMs: number; isFile(): boolean; isDirectory(): boolean }>;
	watch(path: string, options: { recursive: boolean }, listener: (event: string, fileName?: string) => void): { close(): void };
}

export const nodeWorkspaceFs: WorkspaceFs = {
	readFile: (path) => readFile(path, "utf8"),
	readdir: async (path, options) => options?.withFileTypes ? readdir(path, { withFileTypes: true }) : readdir(path),
	stat: async (path) => {
		const value = await stat(path);
		return { size: value.size, mtimeMs: value.mtimeMs, isFile: () => value.isFile(), isDirectory: () => value.isDirectory() };
	},
	watch: (path, options, listener) => watch(path, options, (event, fileName) => listener(event, fileName === null ? undefined : String(fileName))),
};

export interface OwnedProcess {
	id: string;
	pid?: number;
	argv: string[];
	cwd: string;
	startedAt: string;
	stdout: string;
	stderr: string;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
}

export interface ProcessSpawner {
	(executable: string, args: string[], options: { cwd: string; env?: Record<string, string> }): ChildProcessWithoutNullStreams;
}

export class OwnedProcessManager {
	private readonly processes = new Map<string, { info: OwnedProcess; child: ChildProcessWithoutNullStreams }>();
	private nextId = 1;

	constructor(private readonly spawner: ProcessSpawner = (executable, args, options) => {
		const child = spawn(executable, args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		child.stdin.end();
		return child;
	}) {}

	start(executable: string, args: string[], cwd: string, env?: Record<string, string>): OwnedProcess {
		const id = `dev-${this.nextId++}`;
		const child = this.spawner(executable, args, { cwd, env });
		const info: OwnedProcess = {
			id,
			pid: child.pid,
			argv: [executable, ...args],
			cwd,
			startedAt: new Date().toISOString(),
			stdout: "",
			stderr: "",
		};
		const append = (field: "stdout" | "stderr", chunk: Buffer) => {
			info[field] = (info[field] + chunk.toString("utf8")).slice(-DEFAULT_OUTPUT_LIMIT);
		};
		child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));
		child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
		child.on("error", (error) => {
			append("stderr", Buffer.from(`${error.message}\n`));
			info.exitCode = null;
		});
		child.on("close", (exitCode, signal) => {
			info.exitCode = exitCode;
			info.signal = signal;
		});
		this.processes.set(id, { info, child });
		return { ...info };
	}

	list(): OwnedProcess[] {
		return [...this.processes.values()].map(({ info }) => ({ ...info }));
	}

	stop(id: string): boolean {
		const owned = this.processes.get(id);
		if (!owned) return false;
		if (owned.info.exitCode === undefined) owned.child.kill("SIGTERM");
		return true;
	}

	stopAll(): void {
		for (const id of this.processes.keys()) this.stop(id);
	}
}
