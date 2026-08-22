import type { CommandResult, CommandRunner } from "./host.js";
import { resolveInWorkspace } from "./workspace.js";

export type GitAction =
	| "status"
	| "diff"
	| "log"
	| "branches"
	| "conflicts"
	| "stage"
	| "commit"
	| "create_branch"
	| "switch_branch"
	| "conflict_take"
	| "abort_operation";

export interface GitRequest {
	action: GitAction;
	paths?: string[];
	message?: string;
	branch?: string;
	staged?: boolean;
	limit?: number;
	side?: "ours" | "theirs";
	operation?: "merge" | "rebase" | "cherry-pick";
}

export const MUTATING_GIT_ACTIONS = new Set<GitAction>([
	"stage",
	"commit",
	"create_branch",
	"switch_branch",
	"conflict_take",
	"abort_operation",
]);

function safePaths(root: string, paths: string[] | undefined): string[] {
	if (!paths?.length) throw new Error("At least one workspace-relative path is required.");
	return paths.map((path) => {
		resolveInWorkspace(root, path);
		if (path.startsWith("-")) throw new Error(`Git paths may not start with '-': ${path}`);
		return path;
	});
}

function branchName(name: string | undefined): string {
	if (!name?.trim()) throw new Error("A branch name is required.");
	if (name.startsWith("-") || /[\s~^:?*[\\]/.test(name) || name.includes("..") || name.endsWith(".") || name.endsWith("/")) {
		throw new Error(`Unsafe branch name: ${name}`);
	}
	return name;
}

export async function runGit(runner: CommandRunner, root: string, request: GitRequest): Promise<CommandResult> {
	let args: string[];
	switch (request.action) {
		case "status":
			args = ["status", "--short", "--branch", "--untracked-files=all"];
			break;
		case "diff":
			args = ["diff", "--no-ext-diff", "--no-color"];
			if (request.staged) args.push("--cached");
			if (request.paths?.length) args.push("--", ...safePaths(root, request.paths));
			break;
		case "log":
			args = ["log", `-${Math.min(Math.max(request.limit ?? 20, 1), 100)}`, "--date=iso-strict", "--format=%h%x09%ad%x09%an%x09%s"];
			break;
		case "branches":
			args = ["branch", "--all", "--format=%(HEAD) %(refname:short) %(upstream:short)"];
			break;
		case "conflicts":
			args = ["diff", "--name-only", "--diff-filter=U"];
			break;
		case "stage":
			args = ["add", "--", ...safePaths(root, request.paths)];
			break;
		case "commit":
			if (!request.message?.trim()) throw new Error("A non-empty commit message is required.");
			args = ["commit", "-m", request.message];
			break;
		case "create_branch":
			args = ["switch", "-c", branchName(request.branch)];
			break;
		case "switch_branch":
			args = ["switch", branchName(request.branch)];
			break;
		case "conflict_take":
			if (!request.side) throw new Error("Choose either ours or theirs.");
			args = ["checkout", `--${request.side}`, "--", ...safePaths(root, request.paths)];
			break;
		case "abort_operation":
			if (!request.operation) throw new Error("Specify merge, rebase, or cherry-pick.");
			args = [request.operation, "--abort"];
			break;
		default:
			throw new Error(`Unsupported git action: ${String(request.action)}`);
	}
	return runner.run("git", args, { cwd: root, timeoutMs: 30_000 });
}
