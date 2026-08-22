import { describe, expect, it } from "vitest";
import { MUTATING_GIT_ACTIONS, runGit } from "../src/git.ts";
import type { CommandRunner, RunOptions } from "../src/host.ts";

function runner() {
	const calls: Array<{ executable: string; args: string[]; options: RunOptions }> = [];
	const value: CommandRunner = {
		which: async () => "/usr/bin/git",
		run: async (executable, args, options) => {
			calls.push({ executable, args, options });
			return { argv: [executable, ...args], cwd: options.cwd, exitCode: 0, signal: null, stdout: "ok", stderr: "", timedOut: false, truncated: false };
		},
	};
	return { value, calls };
}

describe("runGit", () => {
	it("uses fixed argv for read-only repository inspection", async () => {
		const fake = runner();
		await runGit(fake.value, "/repo", { action: "status" });
		expect(fake.calls[0]).toMatchObject({ executable: "git", args: ["status", "--short", "--branch", "--untracked-files=all"], options: { cwd: "/repo" } });
		await runGit(fake.value, "/repo", { action: "diff", staged: true, paths: ["src/a.ts"] });
		expect(fake.calls[1]?.args).toEqual(["diff", "--no-ext-diff", "--no-color", "--cached", "--", "src/a.ts"]);
	});

	it("builds guarded mutation argv without shell interpolation", async () => {
		const fake = runner();
		await runGit(fake.value, "/repo", { action: "commit", message: "subject; still one argv" });
		expect(fake.calls[0]?.args).toEqual(["commit", "-m", "subject; still one argv"]);
		expect(MUTATING_GIT_ACTIONS.has("commit")).toBe(true);
	});

	it("rejects unsafe paths and branch names before invoking git", async () => {
		const fake = runner();
		await expect(runGit(fake.value, "/repo", { action: "stage", paths: ["../outside"] })).rejects.toThrow(/outside/);
		await expect(runGit(fake.value, "/repo", { action: "create_branch", branch: "bad name" })).rejects.toThrow(/Unsafe/);
		expect(fake.calls).toEqual([]);
	});

	it("supports explicit conflict inspection and abort operations", async () => {
		const fake = runner();
		await runGit(fake.value, "/repo", { action: "conflicts" });
		await runGit(fake.value, "/repo", { action: "abort_operation", operation: "rebase" });
		expect(fake.calls.map((call) => call.args)).toEqual([
			["diff", "--name-only", "--diff-filter=U"],
			["rebase", "--abort"],
		]);
	});
});
