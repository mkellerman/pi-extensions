import { describe, expect, it } from "vitest";
import { discover, isLockValid, parseLock } from "../src/discovery.ts";
import type { DiscoveryDeps } from "../src/types.ts";

function makeDeps(overrides: Partial<Omit<DiscoveryDeps, "env">> & { files?: Record<string, string>; mtimes?: Record<string, number>; env?: Record<string, string> }): DiscoveryDeps {
	const files: Record<string, string> = overrides.files ?? {};
	const mtimes: Record<string, number> = overrides.mtimes ?? {};
	const envVars: Record<string, string> = overrides.env ?? {};
	return {
		readdir: overrides.readdir ?? (async () => Object.keys(files).map((p) => p.split("/").pop() as string)),
		readFile: overrides.readFile ?? (async (path) => {
			const body = files[path];
			if (body === undefined) throw new Error(`no file ${path}`);
			return body;
		}),
		stat: overrides.stat ?? (async (path) => ({ mtimeMs: mtimes[path] ?? 0 })),
		isPidAlive: overrides.isPidAlive ?? (() => true),
		probeTcp: overrides.probeTcp ?? (async () => true),
		homedir: overrides.homedir ?? (() => "/home/u"),
		env: (name) => envVars[name],
		cwd: overrides.cwd ?? (() => "/repo"),
	};
}

describe("parseLock", () => {
	it("reads JSON locks and takes the port from the filename", () => {
		const lock = parseLock(
			"12345.lock",
			JSON.stringify({ pid: 42, workspaceFolders: ["/repo"], ideName: "VS Code", transport: "ws", authToken: "tok" }),
		);
		expect(lock).toEqual({
			port: 12345,
			pid: 42,
			ideName: "VS Code",
			useWebSocket: true,
			runningInWindows: false,
			authToken: "tok",
			workspaceFolders: ["/repo"],
		});
	});

	it("falls back to line-per-folder for legacy plain-text locks", () => {
		const lock = parseLock("222.lock", "/repo\n/other\n");
		expect(lock?.workspaceFolders).toEqual(["/repo", "/other"]);
		expect(lock?.useWebSocket).toBe(false);
	});

	it("rejects a non-numeric filename", () => {
		expect(parseLock("weird.lock", "{}")).toBeUndefined();
	});
});

describe("isLockValid", () => {
	const base = { port: 1, useWebSocket: true, runningInWindows: false, workspaceFolders: [] as string[] };

	it("accepts when a workspace folder contains cwd", () => {
		const deps = makeDeps({ cwd: () => "/repo/sub" });
		expect(isLockValid({ ...base, workspaceFolders: ["/repo"] }, deps)).toBe(true);
	});

	it("rejects an unrelated workspace", () => {
		const deps = makeDeps({ cwd: () => "/elsewhere" });
		expect(isLockValid({ ...base, workspaceFolders: ["/repo"] }, deps)).toBe(false);
	});

	it("accepts on a matching port hint regardless of workspace", () => {
		const deps = makeDeps({ cwd: () => "/elsewhere", env: { CLAUDE_CODE_SSE_PORT: "1" } });
		expect(isLockValid({ ...base, port: 1, workspaceFolders: ["/repo"] }, deps)).toBe(true);
	});

	it("skips the check when told to", () => {
		const deps = makeDeps({ cwd: () => "/elsewhere", env: { CLAUDE_CODE_IDE_SKIP_VALID_CHECK: "1" } });
		expect(isLockValid({ ...base, workspaceFolders: ["/repo"] }, deps)).toBe(true);
	});
});

describe("discover", () => {
	it("returns valid endpoints newest-first and builds ws URLs", async () => {
		const dir = "/home/u/.claude/ide";
		const deps = makeDeps({
			files: {
				[`${dir}/100.lock`]: JSON.stringify({ pid: 1, workspaceFolders: ["/repo"], ideName: "Old", transport: "ws" }),
				[`${dir}/200.lock`]: JSON.stringify({ pid: 2, workspaceFolders: ["/repo"], ideName: "New", transport: "ws", authToken: "t" }),
			},
			mtimes: { [`${dir}/100.lock`]: 10, [`${dir}/200.lock`]: 20 },
			cwd: () => "/repo",
		});
		const endpoints = await discover(deps);
		expect(endpoints.map((e) => e.name)).toEqual(["New", "Old"]);
		expect(endpoints[0]).toMatchObject({ url: "ws://127.0.0.1:200", authToken: "t", valid: true });
	});

	it("drops locks whose process is dead", async () => {
		const dir = "/home/u/.claude/ide";
		const deps = makeDeps({
			files: { [`${dir}/300.lock`]: JSON.stringify({ pid: 9, workspaceFolders: ["/repo"], transport: "ws" }) },
			cwd: () => "/repo",
			isPidAlive: () => false,
			probeTcp: async () => false,
		});
		expect(await discover(deps)).toEqual([]);
	});

	it("honors a host override", async () => {
		const dir = "/home/u/.claude/ide";
		const deps = makeDeps({
			files: { [`${dir}/400.lock`]: JSON.stringify({ pid: 1, workspaceFolders: ["/repo"], transport: "ws" }) },
			cwd: () => "/repo",
			env: { CLAUDE_CODE_IDE_HOST_OVERRIDE: "10.0.0.5" },
		});
		const endpoints = await discover(deps);
		expect(endpoints[0]?.url).toBe("ws://10.0.0.5:400");
	});

	it("returns nothing when the beacon directory is missing", async () => {
		const deps = makeDeps({ readdir: async () => { throw new Error("ENOENT"); } });
		expect(await discover(deps)).toEqual([]);
	});
});
