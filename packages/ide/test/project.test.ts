import { describe, expect, it } from "vitest";
import type { CommandRunner, OwnedProcess, WorkspaceFs } from "../src/host.ts";
import { declaredScriptArgv, detectPorts, detectProject, runGeneric, runProjectScript } from "../src/project.ts";

function packageFs(body: unknown): WorkspaceFs {
	return {
		readFile: async (path) => {
			if (path === "/repo/package.json") return JSON.stringify(body);
			throw new Error("ENOENT");
		},
		readdir: async () => [],
		stat: async () => ({ size: 0, mtimeMs: 0, isFile: () => true, isDirectory: () => false }),
		watch: () => ({ close() {} }),
	};
}

function commandRunner() {
	const calls: Array<{ executable: string; args: string[] }> = [];
	const runner: CommandRunner = {
		which: async () => undefined,
		run: async (executable, args, options) => {
			calls.push({ executable, args });
			return { argv: [executable, ...args], cwd: options.cwd, exitCode: 0, signal: null, stdout: "passed", stderr: "", timedOut: false, truncated: false };
		},
	};
	return { runner, calls };
}

describe("project detection and scripts", () => {
	it("detects saved package.json scripts", async () => {
		const project = await detectProject(packageFs({ name: "demo", scripts: { test: "vitest run", lint: "biome check ." } }), "/repo");
		expect(project).toMatchObject({ root: "/repo", kind: "node", manifest: "package.json", name: "demo" });
		expect(project.scripts).toEqual({ test: "vitest run", lint: "biome check ." });
		expect(declaredScriptArgv(project, "test", ["one value"])).toEqual(["npm", ["run", "test", "--", "one value"]]);
	});

	it("runs declared Node scripts as npm argv", async () => {
		const project = await detectProject(packageFs({ scripts: { check: "tsc --noEmit" } }), "/repo");
		const fake = commandRunner();
		const result = await runProjectScript(fake.runner, project, "check");
		expect(result.stdout).toBe("passed");
		expect(fake.calls).toEqual([{ executable: "npm", args: ["run", "check"] }]);
	});

	it("refuses dependency installers and generic shell/package-manager execution", async () => {
		const project = await detectProject(packageFs({ scripts: { setup: "npm install" } }), "/repo");
		expect(() => declaredScriptArgv(project, "setup")).toThrow(/Dependency installation/);
		await expect(runGeneric(commandRunner().runner, "/repo", "npx", ["tool"])).rejects.toThrow(/does not permit/);
		await expect(runGeneric(commandRunner().runner, "/repo", "bash", ["-c", "echo no"])).rejects.toThrow(/does not permit/);
	});
});

describe("port detection", () => {
	it("extracts bounded ports only from extension-owned output", () => {
		const process: OwnedProcess = {
			id: "dev-1",
			pid: 1,
			argv: ["node", "server.js"],
			cwd: "/repo",
			startedAt: "now",
			stdout: "ready at http://localhost:4321 and port 65536",
			stderr: "fallback port 9876",
		};
		expect(detectPorts(process)).toEqual([4321, 9876]);
	});
});
