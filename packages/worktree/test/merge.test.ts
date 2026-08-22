import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import extension from "../src/index.ts";

type ExecCall = { command: string; args: string[]; cwd?: string };

const porcelain = [
	"worktree /repo",
	"HEAD aaaaaaaaaaaa",
	"branch refs/heads/main",
	"",
	"worktree /wt",
	"HEAD bbbbbbbbbbbb",
	"branch refs/heads/feature/reverse-merge",
	"",
].join("\n");

function harness(
	cwd: string,
	settings: {
		sourceDirty?: boolean;
		destinationDirty?: boolean;
		mergeFails?: boolean;
	} = {},
) {
	let handler:
		| ((raw: string, ctx: ExtensionCommandContext) => Promise<void> | void)
		| undefined;
	const calls: ExecCall[] = [];
	const exec = vi.fn(
		async (command: string, args: string[], options?: { cwd?: string }) => {
			calls.push({ command, args, cwd: options?.cwd });
			if (args.join(" ") === "rev-parse --show-toplevel")
				return { stdout: `${cwd}\n`, stderr: "", code: 0 };
			if (args.join(" ") === "worktree list --porcelain")
				return { stdout: porcelain, stderr: "", code: 0 };
			if (args.join(" ") === "status --porcelain")
				return {
					stdout:
						(settings.sourceDirty && options?.cwd === "/wt") ||
						(settings.destinationDirty && options?.cwd === "/repo")
							? " M README.md\n"
							: "",
					stderr: "",
					code: 0,
				};
			if (args[0] === "log")
				return { stdout: "d7aa9d6 feature work\n", stderr: "", code: 0 };
			if (args[0] === "merge")
				return settings.mergeFails
					? { stdout: "", stderr: "merge failed", code: 1 }
					: { stdout: "", stderr: "", code: 0 };
			if (args[0] === "stash") return { stdout: "", stderr: "", code: 0 };
			throw new Error(`Unexpected git invocation: ${args.join(" ")}`);
		},
	);
	const pi = {
		exec,
		registerTool: vi.fn(),
		registerCommand: (
			_name: string,
			definition: { handler: typeof handler },
		) => {
			handler = definition.handler;
		},
	};
	extension(pi as unknown as ExtensionAPI);
	const notify = vi.fn();
	const confirm = vi.fn(async () => true);
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify, confirm, select: vi.fn(), input: vi.fn() },
	};
	return {
		run: (raw: string) =>
			handler?.(raw, ctx as unknown as ExtensionCommandContext),
		calls,
		notify,
		confirm,
		ctx,
	};
}

describe("worktree merge", () => {
	it("merges the current secondary worktree into the primary checkout when no path is given", async () => {
		const h = harness("/wt");

		await h.run("merge");

		expect(h.calls).toContainEqual({
			command: "git",
			args: ["log", "--oneline", "HEAD..feature/reverse-merge"],
			cwd: "/repo",
		});
		expect(h.calls).toContainEqual({
			command: "git",
			args: ["merge", "feature/reverse-merge"],
			cwd: "/repo",
		});
		expect(h.confirm).toHaveBeenCalledTimes(1);
		expect(h.notify).toHaveBeenCalledWith(
			expect.stringContaining("Switch to /repo before removing it"),
			"info",
		);
	});

	it("keeps the picker flow when run from the primary checkout", async () => {
		const h = harness("/repo");
		h.ctx.ui.select.mockResolvedValue("/wt");
		h.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

		await h.run("merge");

		expect(h.ctx.ui.select).toHaveBeenCalled();
		expect(h.calls).toContainEqual({
			command: "git",
			args: ["merge", "feature/reverse-merge"],
			cwd: "/repo",
		});
		expect(h.confirm).toHaveBeenCalledTimes(2);
	});

	it("suggests autostash when the source worktree is dirty", async () => {
		const h = harness("/wt", { sourceDirty: true });

		await h.run("merge");

		expect(h.notify).toHaveBeenCalledWith(
			expect.stringContaining("/worktree merge --autostash"),
			"error",
		);
		expect(h.calls.some((call) => call.args[0] === "merge")).toBe(false);
	});

	it("autostashes and restores dirty source changes", async () => {
		const h = harness("/wt", { sourceDirty: true });

		await h.run("merge --autostash");

		expect(h.calls).toContainEqual({
			command: "git",
			args: [
				"stash",
				"push",
				"--include-untracked",
				"--message",
				"pi-worktree source autostash",
			],
			cwd: "/wt",
		});
		expect(h.calls).toContainEqual({
			command: "git",
			args: ["stash", "pop", "--index", "stash@{0}"],
			cwd: "/wt",
		});
		expect(h.calls).toContainEqual({
			command: "git",
			args: ["merge", "feature/reverse-merge"],
			cwd: "/repo",
		});
	});

	it("stashes and restores dirty destination changes around the merge", async () => {
		const h = harness("/wt", { destinationDirty: true });

		await h.run("merge");

		const commands = h.calls.map((call) => call.args[0]);
		expect(commands.indexOf("stash")).toBeLessThan(commands.indexOf("merge"));
		expect(h.calls).toContainEqual({
			command: "git",
			args: [
				"stash",
				"push",
				"--include-untracked",
				"--message",
				"pi-worktree automatic merge stash",
			],
			cwd: "/repo",
		});
		expect(h.calls).toContainEqual({
			command: "git",
			args: ["stash", "pop", "--index", "stash@{0}"],
			cwd: "/repo",
		});
		expect(h.confirm).toHaveBeenCalledTimes(2);
	});

	it("keeps the automatic stash when the merge fails", async () => {
		const h = harness("/wt", { destinationDirty: true, mergeFails: true });

		await h.run("merge");

		expect(h.calls).not.toContainEqual({
			command: "git",
			args: ["stash", "pop", "--index", "stash@{0}"],
			cwd: "/repo",
		});
		expect(h.notify).toHaveBeenCalledWith(
			expect.stringContaining("Destination changes remain saved in stash@{0}"),
			"error",
		);
	});
});
