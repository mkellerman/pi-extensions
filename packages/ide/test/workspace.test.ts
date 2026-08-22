import { describe, expect, it } from "vitest";
import type { WorkspaceFs } from "../src/host.ts";
import { inspectPath, listWorkspace, resolveInWorkspace, WorkspaceWatcher } from "../src/workspace.ts";

function fakeFs(): WorkspaceFs & { emit(event: string, file?: string): void; closed: boolean } {
	let listener: ((event: string, file?: string) => void) | undefined;
	const directories: Record<string, Array<{ name: string; directory: boolean }>> = {
		"/repo": [
			{ name: "src", directory: true },
			{ name: "package.json", directory: false },
			{ name: ".secret", directory: false },
			{ name: "node_modules", directory: true },
		],
		"/repo/src": [{ name: "a.ts", directory: false }],
	};
	const fs = {
		closed: false,
		readFile: async () => "",
		readdir: async (path: string) => (directories[path] ?? []).map((item) => ({
			name: item.name,
			isDirectory: () => item.directory,
			isFile: () => !item.directory,
		})),
		stat: async (path: string) => ({
			size: path.endsWith("a.ts") ? 12 : 2,
			mtimeMs: 10,
			isFile: () => !directories[path],
			isDirectory: () => Boolean(directories[path]),
		}),
		watch: (_path: string, _options: { recursive: boolean }, cb: (event: string, file?: string) => void) => {
			listener = cb;
			return { close: () => { fs.closed = true; } };
		},
		emit: (event: string, file?: string) => listener?.(event, file),
	};
	return fs;
}

describe("workspace inspection", () => {
	it("rejects lexical paths outside the workspace", () => {
		expect(() => resolveInWorkspace("/repo", "../outside")).toThrow(/outside/);
		expect(resolveInWorkspace("/repo", "src/a.ts")).toBe("/repo/src/a.ts");
	});

	it("inspects and lists saved files with depth, ignore, and count limits", async () => {
		const fs = fakeFs();
		expect(await inspectPath(fs, "/repo", "src/a.ts")).toMatchObject({ path: "src/a.ts", type: "file", size: 12 });
		const listed = await listWorkspace(fs, "/repo", { depth: 2, limit: 10 });
		expect(listed.entries.map((entry) => entry.path)).toEqual(["src", "src/a.ts", "package.json"]);
		expect(listed.truncated).toBe(false);
		const capped = await listWorkspace(fs, "/repo", { limit: 1 });
		expect(capped.entries).toHaveLength(1);
		expect(capped.truncated).toBe(true);
	});
});

describe("WorkspaceWatcher", () => {
	it("records only explicit saved-file events and closes watches", () => {
		const fs = fakeFs();
		const watcher = new WorkspaceWatcher(fs, "/repo");
		const id = watcher.start("src", true);
		fs.emit("change", "a.ts");
		expect(watcher.changes()).toEqual({
			events: [{ sequence: 1, event: "change", path: "src/a.ts" }],
			latest: 1,
			truncated: false,
		});
		expect(watcher.stop(id)).toBe(true);
		expect(fs.closed).toBe(true);
	});

	it("reports when the rolling event history has dropped entries", () => {
		const fs = fakeFs();
		const watcher = new WorkspaceWatcher(fs, "/repo");
		watcher.start("src", true);
		for (let index = 0; index < 501; index++) fs.emit("change", "a.ts");
		const changes = watcher.changes(0, 500);
		expect(changes.events[0]?.sequence).toBe(2);
		expect(changes.truncated).toBe(true);
		watcher.close();
	});
});
