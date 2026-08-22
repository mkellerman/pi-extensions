import { describe, expect, it } from "vitest";
import type { CommandRunner, RunOptions } from "../src/host.ts";
import { detectVsCodeCli, runVsCode, validateVsCodeUri } from "../src/vscode.ts";

function fakeRunner(found = true) {
	const calls: Array<{ executable: string; args: string[]; options: RunOptions }> = [];
	const runner: CommandRunner = {
		which: async (name) => found && name === "code" ? "/usr/local/bin/code" : undefined,
		run: async (executable, args, options) => {
			calls.push({ executable, args, options });
			return { argv: [executable, ...args], cwd: options.cwd, exitCode: 0, signal: null, stdout: "1.99.0\ncommit\n", stderr: "", timedOut: false, truncated: false };
		},
	};
	return { runner, calls };
}

describe("VS Code CLI capability detection", () => {
	it("detects only an available CLI and declares exclusions", async () => {
		const fake = fakeRunner();
		const capability = await detectVsCodeCli(fake.runner, "/repo");
		expect(capability).toMatchObject({ available: true, executable: "/usr/local/bin/code", version: "1.99.0" });
		expect(capability.exclusions).toContain("integrated terminal control");
		expect(capability.exclusions).toContain("command: URIs");
	});

	it("reports unavailable without claiming editor state", async () => {
		expect(await detectVsCodeCli(fakeRunner(false).runner, "/repo")).toMatchObject({ available: false });
	});
});

describe("VS Code CLI argv and URI policy", () => {
	it("uses argv-only navigation for workspace files", async () => {
		const fake = fakeRunner();
		await runVsCode(fake.runner, "/repo", "code", { action: "goto", path: "src/a.ts", line: 5, column: 2 });
		expect(fake.calls[0]?.args).toEqual(["--reuse-window", "--goto", "/repo/src/a.ts:5:2"]);
		await expect(runVsCode(fake.runner, "/repo", "code", { action: "open", path: "../outside" })).rejects.toThrow(/outside/);
	});

	it("allowlists resources and web URLs but rejects command dispatch", () => {
		expect(validateVsCodeUri("file:///repo/a.ts")).toBe("file:///repo/a.ts");
		expect(validateVsCodeUri("https://example.com/docs?q=1")).toBe("https://example.com/docs?q=1");
		expect(validateVsCodeUri("vscode://file/repo/a.ts")).toBe("vscode://file/repo/a.ts");
		expect(validateVsCodeUri("vscode-remote://ssh-remote+host/work/a.ts")).toContain("vscode-remote://");
		expect(() => validateVsCodeUri("command:workbench.action.terminal.new")).toThrow(/unsupported/);
		expect(() => validateVsCodeUri("vscode://settings/editor.fontSize")).toThrow(/allowlisted/);
	});

	it("supports extension inventory but no install/uninstall argv", async () => {
		const fake = fakeRunner();
		await runVsCode(fake.runner, "/repo", "code", { action: "list_extensions" });
		expect(fake.calls[0]?.args).toEqual(["--list-extensions", "--show-versions"]);
	});
});
