/**
 * discovery.ts — find a connectable editor by reading the on-disk beacon.
 *
 * The editor extension writes one lock file per open window into a well-known
 * directory; the filename stem is the MCP server's port. We read those locks,
 * keep the ones whose workspace contains our working directory (or whose port
 * matches the port hint), and rank them most-recent-first. All filesystem and
 * environment access is injected so the whole flow is unit-testable.
 */

import { join, resolve, sep } from "node:path";
import { ENV_HOST_OVERRIDE, ENV_PORT, ENV_SKIP_VALID_CHECK, LOCK_DIR } from "./protocol.js";
import type { DiscoveryDeps, IdeEndpoint, LockInfo } from "./types.js";

/** Parse a lock file's JSON body into a LockInfo. Returns undefined if unusable. */
export function parseLock(fileName: string, body: string): LockInfo | undefined {
	const stem = fileName.replace(/\.lock$/, "");
	const port = Number.parseInt(stem, 10);
	if (!Number.isInteger(port) || port <= 0) return undefined;

	let workspaceFolders: string[] = [];
	let pid: number | undefined;
	let ideName: string | undefined;
	let useWebSocket = false;
	let runningInWindows = false;
	let authToken: string | undefined;

	try {
		const parsed = JSON.parse(body) as Record<string, unknown>;
		if (Array.isArray(parsed.workspaceFolders)) {
			workspaceFolders = parsed.workspaceFolders.filter((f): f is string => typeof f === "string");
		}
		if (typeof parsed.pid === "number") pid = parsed.pid;
		if (typeof parsed.ideName === "string") ideName = parsed.ideName;
		useWebSocket = parsed.transport === "ws";
		runningInWindows = parsed.runningInWindows === true;
		if (typeof parsed.authToken === "string") authToken = parsed.authToken;
	} catch {
		// Legacy plain-text lock: each non-empty line is a workspace folder.
		workspaceFolders = body
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
	}

	return { port, pid, ideName, useWebSocket, runningInWindows, authToken, workspaceFolders };
}

/** True when `cwd` equals `folder` or sits beneath it. */
function workspaceContains(folder: string, cwd: string): boolean {
	const root = resolve(folder);
	const here = resolve(cwd);
	return here === root || here.startsWith(root + sep);
}

function hostFor(deps: DiscoveryDeps): string {
	return deps.env(ENV_HOST_OVERRIDE) ?? "127.0.0.1";
}

function endpointUrl(host: string, lock: LockInfo): string {
	return lock.useWebSocket ? `ws://${host}:${lock.port}` : `http://${host}:${lock.port}/sse`;
}

/** Whether a lock is valid for this session: port hint match, or workspace covers cwd. */
export function isLockValid(lock: LockInfo, deps: DiscoveryDeps): boolean {
	if (deps.env(ENV_SKIP_VALID_CHECK)) return true;
	const portHint = deps.env(ENV_PORT);
	if (portHint && lock.port === Number.parseInt(portHint, 10)) return true;
	const cwd = deps.cwd();
	return lock.workspaceFolders.some((folder) => folder && workspaceContains(folder, cwd));
}

/** Whether the editor process behind a lock still appears to be alive. */
async function isLive(lock: LockInfo, host: string, deps: DiscoveryDeps): Promise<boolean> {
	if (lock.pid) return deps.isPidAlive(lock.pid);
	return deps.probeTcp(host, lock.port);
}

interface DatedLock {
	fileName: string;
	mtimeMs: number;
	lock: LockInfo;
}

/** Read and parse every lock in the beacon directory, newest first. */
async function readLocks(deps: DiscoveryDeps): Promise<DatedLock[]> {
	const dir = join(deps.homedir(), LOCK_DIR);
	let names: string[];
	try {
		names = (await deps.readdir(dir)).filter((n) => n.endsWith(".lock"));
	} catch {
		return [];
	}
	const dated: DatedLock[] = [];
	for (const fileName of names) {
		const path = join(dir, fileName);
		try {
			const [body, stat] = await Promise.all([deps.readFile(path), deps.stat(path)]);
			const lock = parseLock(fileName, body);
			if (lock) dated.push({ fileName, mtimeMs: stat.mtimeMs, lock });
		} catch {
			// Unreadable lock — skip it.
		}
	}
	return dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Discover connectable editor endpoints, newest first. When `requireLive` is
 * set (the default), locks whose owning process looks dead are dropped.
 */
export async function discover(
	deps: DiscoveryDeps,
	options: { requireLive?: boolean } = {},
): Promise<IdeEndpoint[]> {
	const requireLive = options.requireLive ?? true;
	const host = hostFor(deps);
	const dated = await readLocks(deps);
	const out: IdeEndpoint[] = [];
	for (const { lock } of dated) {
		const valid = isLockValid(lock, deps);
		if (!valid) continue;
		if (requireLive && !(await isLive(lock, host, deps))) continue;
		out.push({
			url: endpointUrl(host, lock),
			name: lock.ideName ?? "IDE",
			port: lock.port,
			authToken: lock.authToken,
			workspaceFolders: lock.workspaceFolders,
			valid,
		});
	}
	return out;
}
