import { describe, expect, it, vi } from "vitest";
import type { CommandRunner, WorkspaceFs } from "../src/host.ts";
import { registerHostTools } from "../src/host-tools.ts";

function harness() {
	const tools = new Map<string, any>();
	const calls: string[][] = [];
	const runner: CommandRunner = {
		which: async (name) => name === "code" ? "/bin/code" : undefined,
		run: async (executable, args, options) => {
			calls.push([executable, ...args]);
			return { argv: [executable, ...args], cwd: options.cwd, exitCode: 0, signal: null, stdout: executable.endsWith("code") ? "1.2.3\n" : "ok", stderr: "", timedOut: false, truncated: false };
		},
	};
	const fs: WorkspaceFs = {
		readFile: async (path) => path.endsWith("package.json") ? JSON.stringify({ scripts: { test: "vitest run" } }) : "",
		readdir: async () => [],
		stat: async () => ({ size: 1, mtimeMs: 1, isFile: () => true, isDirectory: () => false }),
		watch: () => ({ close() {} }),
	};
	const pi = { registerTool: (tool: any) => tools.set(tool.name, tool) };
	const runtime = registerHostTools(pi as any, { fs, runner });
	return { tools, calls, runtime };
}

function ctx(hasUI: boolean, answer = false) {
	return { cwd: "/repo", hasUI, ui: { confirm: vi.fn(async () => answer) } };
}

describe("host tool registration and guards", () => {
	it("registers the compact action-oriented host tools", () => {
		const h = harness();
		expect([...h.tools.keys()]).toEqual(["ide_workspace", "ide_git", "ide_project", "ide_lsp", "ide_vscode"]);
		h.runtime.close();
	});

	it("allows read-only Git inspection but refuses mutation without confirmation", async () => {
		const h = harness();
		const git = h.tools.get("ide_git");
		const status = await git.execute("id", { action: "status" }, undefined, undefined, ctx(false));
		expect(status.content[0].text).toContain('"source": "project_git"');
		expect(h.calls).toHaveLength(1);
		const stage = await git.execute("id", { action: "stage", paths: ["a.ts"] }, undefined, undefined, ctx(false));
		expect(stage.content[0].text).toContain("confirmation is required");
		expect(h.calls).toHaveLength(1);
		h.runtime.close();
	});

	it("runs confirmed mutations and refuses script execution headlessly", async () => {
		const h = harness();
		const git = h.tools.get("ide_git");
		await git.execute("id", { action: "stage", paths: ["a.ts"] }, undefined, undefined, ctx(true, true));
		expect(h.calls.at(-1)).toEqual(["git", "add", "--", "a.ts"]);
		const project = h.tools.get("ide_project");
		const result = await project.execute("id", { action: "run_script", script: "test" }, undefined, undefined, ctx(false));
		expect(result.content[0].text).toContain("confirmation is required");
		expect(h.calls.some((call) => call[0] === "npm")).toBe(false);
		h.runtime.close();
	});

	it("returns explicit source taxonomy and a result for invalid actions", async () => {
		const h = harness();
		const workspace = h.tools.get("ide_workspace");
		const invalid = await workspace.execute("id", { action: "invalid" }, undefined, undefined, ctx(false));
		expect(invalid.content[0].text).toContain("Unsupported ide_workspace action");
		const vscode = h.tools.get("ide_vscode");
		const detected = await vscode.execute("id", { action: "detect" }, undefined, undefined, ctx(false));
		expect(detected.content[0].text).toContain('"source": "vscode_cli"');
		h.runtime.close();
	});
});
