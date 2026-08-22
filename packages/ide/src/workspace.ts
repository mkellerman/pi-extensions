import { relative, resolve, sep } from "node:path";
import type { WorkspaceFs } from "./host.js";

export const WORKSPACE_FILE_LIMIT = 500;
export const WORKSPACE_EVENT_LIMIT = 500;
const DEFAULT_IGNORES = new Set([".git", "node_modules", ".next", "dist", "build", "coverage"]);

export interface WorkspaceEntry {
	path: string;
	type: "file" | "directory";
	size?: number;
	mtimeMs?: number;
}

export interface WatchEvent {
	sequence: number;
	event: string;
	path: string;
}

export function resolveInWorkspace(root: string, candidate = "."): string {
	const base = resolve(root);
	const target = resolve(base, candidate);
	const rel = relative(base, target);
	if (rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new Error(`Path is outside the saved-file workspace: ${candidate}`);
	}
	return target;
}

export async function inspectPath(fs: WorkspaceFs, root: string, path = "."): Promise<WorkspaceEntry> {
	const absolute = resolveInWorkspace(root, path);
	const value = await fs.stat(absolute);
	return {
		path: relative(resolve(root), absolute) || ".",
		type: value.isDirectory() ? "directory" : "file",
		size: value.isFile() ? value.size : undefined,
		mtimeMs: value.mtimeMs,
	};
}

export async function listWorkspace(
	fs: WorkspaceFs,
	root: string,
	options: { path?: string; depth?: number; limit?: number; includeHidden?: boolean } = {},
): Promise<{ entries: WorkspaceEntry[]; truncated: boolean }> {
	const base = resolveInWorkspace(root, options.path ?? ".");
	const maxDepth = Math.min(Math.max(options.depth ?? 3, 0), 8);
	const limit = Math.min(Math.max(options.limit ?? 200, 1), WORKSPACE_FILE_LIMIT);
	const entries: WorkspaceEntry[] = [];
	let truncated = false;

	async function visit(dir: string, depth: number): Promise<void> {
		if (entries.length >= limit) {
			truncated = true;
			return;
		}
		const children = await fs.readdir(dir, { withFileTypes: true });
		for (const raw of children) {
			if (typeof raw === "string") continue;
			if (!options.includeHidden && raw.name.startsWith(".")) continue;
			if (DEFAULT_IGNORES.has(raw.name)) continue;
			const absolute = resolve(dir, raw.name);
			const rel = relative(resolve(root), absolute);
			if (raw.isDirectory()) {
				entries.push({ path: rel, type: "directory" });
				if (depth < maxDepth) await visit(absolute, depth + 1);
			} else if (raw.isFile()) {
				const value = await fs.stat(absolute);
				entries.push({ path: rel, type: "file", size: value.size, mtimeMs: value.mtimeMs });
			}
			if (entries.length >= limit) {
				truncated = true;
				return;
			}
		}
	}

	await visit(base, 0);
	return { entries, truncated };
}

export class WorkspaceWatcher {
	private readonly watches = new Map<string, { close(): void }>();
	private readonly events: WatchEvent[] = [];
	private sequence = 0;
	private nextId = 1;

	constructor(private readonly fs: WorkspaceFs, private readonly root: string) {}

	start(path = ".", recursive = true): string {
		const absolute = resolveInWorkspace(this.root, path);
		const id = `watch-${this.nextId++}`;
		const watcher = this.fs.watch(absolute, { recursive }, (event, fileName) => {
			const changed = fileName ? resolve(absolute, fileName) : absolute;
			let relativePath: string;
			try {
				resolveInWorkspace(this.root, changed);
				relativePath = relative(resolve(this.root), changed) || ".";
			} catch {
				return;
			}
			this.events.push({ sequence: ++this.sequence, event, path: relativePath });
			if (this.events.length > WORKSPACE_EVENT_LIMIT) this.events.shift();
		});
		this.watches.set(id, watcher);
		return id;
	}

	stop(id: string): boolean {
		const watcher = this.watches.get(id);
		if (!watcher) return false;
		watcher.close();
		this.watches.delete(id);
		return true;
	}

	changes(after = 0, limit = 100): { events: WatchEvent[]; latest: number; truncated: boolean } {
		const matching = this.events.filter((event) => event.sequence > after);
		const capped = matching.slice(0, Math.min(Math.max(limit, 1), WORKSPACE_EVENT_LIMIT));
		const oldest = this.events[0]?.sequence;
		const historyLost = oldest !== undefined && after < oldest - 1;
		return { events: capped, latest: this.sequence, truncated: historyLost || capped.length < matching.length };
	}

	close(): void {
		for (const watcher of this.watches.values()) watcher.close();
		this.watches.clear();
	}
}
