import { randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type GitResult = { stdout: string; stderr: string; code: number | null };
type Worktree = { path: string; head?: string; branch?: string; detached: boolean; prunable?: string };
type WorktreeConfig = { postCreate: string[]; preRemove: string[] };

const TIMEOUT = 15_000;
const HOOK_TIMEOUT = 600_000;

export function slugify(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 42) || "task";
}

export function parseWorktrees(output: string): Worktree[] {
  return output.trim().split(/\n\n+/).filter(Boolean).map((block) => {
    const item: Worktree = { path: "", detached: false };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) item.path = line.slice(9);
      else if (line.startsWith("HEAD ")) item.head = line.slice(5);
      else if (line.startsWith("branch ")) item.branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "detached") item.detached = true;
      else if (line.startsWith("prunable")) item.prunable = line.slice(8).trim();
    }
    return item;
  }).filter((item) => item.path);
}

export function parseConfig(text: string): WorktreeConfig {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const list = (key: string): string[] => {
    const value = raw[key] ?? [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`"${key}" must be an array of shell commands`);
    return value as string[];
  };
  return { postCreate: list("postCreate"), preRemove: list("preRemove") };
}

function lines0(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function isSafeRelative(path: string): boolean {
  return path.length > 0 && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

async function copyPlainFiles(sourceRoot: string, targetRoot: string, paths: string[]): Promise<number> {
  let copied = 0;
  for (const path of paths) {
    if (!isSafeRelative(path)) continue;
    const source = resolve(sourceRoot, path);
    const target = resolve(targetRoot, path);
    if (!isSafeRelative(relative(sourceRoot, source)) || !isSafeRelative(relative(targetRoot, target))) continue;
    const stat = await lstat(source).catch(() => undefined);
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    copied++;
  }
  return copied;
}

async function git(pi: ExtensionAPI, cwd: string, args: string[], timeout = TIMEOUT): Promise<GitResult> {
  return pi.exec("git", args, { cwd, timeout });
}

async function repositoryRoot(pi: ExtensionAPI, cwd: string): Promise<string> {
  const result = await git(pi, cwd, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) throw new Error("This command requires a non-bare Git working tree");
  return result.stdout.trim();
}

async function isDirty(pi: ExtensionAPI, cwd: string): Promise<boolean> {
  const status = await git(pi, cwd, ["status", "--porcelain"]);
  if (status.code !== 0) throw new Error(status.stderr.trim() || "Could not inspect working tree");
  return Boolean(status.stdout.trim());
}

async function loadConfig(root: string): Promise<WorktreeConfig> {
  const text = await readFile(join(root, ".pi", "worktree.json"), "utf8").catch(() => undefined);
  if (text === undefined) return { postCreate: [], preRemove: [] };
  try {
    return parseConfig(text);
  } catch (error) {
    throw new Error(`Invalid .pi/worktree.json: ${(error as Error).message}`);
  }
}

async function runHooks(pi: ExtensionAPI, commands: string[], cwd: string): Promise<string | undefined> {
  for (const command of commands) {
    const result = await pi.exec("bash", ["-c", command], { cwd, timeout: HOOK_TIMEOUT });
    if (result.code !== 0) return `\`${command}\` failed: ${(result.stderr || result.stdout).trim().slice(0, 400) || `exit code ${result.code}`}`;
  }
  return undefined;
}

async function registeredWorktree(pi: ExtensionAPI, ctx: { cwd: string }, root: string, requested: string): Promise<Worktree> {
  const result = await git(pi, root, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not list worktrees");
  const target = parseWorktrees(result.stdout).find((item) => item.path === resolve(ctx.cwd, requested));
  if (!target) throw new Error("That path is not a registered worktree");
  return target;
}

async function pickWorktree(pi: ExtensionAPI, ctx: ExtensionCommandContext, root: string, exclude: string): Promise<string | undefined> {
  const result = await git(pi, root, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not list worktrees");
  const options = parseWorktrees(result.stdout).filter((item) => item.path !== exclude);
  if (options.length === 0) throw new Error("No other worktrees are registered");
  return ctx.ui.select("Worktree", options.map((item) => item.path));
}

async function seededFiles(pi: ExtensionAPI, root: string, target: string): Promise<number> {
  const untracked = await git(pi, root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untracked.code !== 0) throw new Error(untracked.stderr.trim() || "Could not inspect untracked files");
  let copied = await copyPlainFiles(root, target, lines0(untracked.stdout));

  const includePath = join(root, ".worktreeinclude");
  const include = await readFile(includePath, "utf8").catch(() => undefined);
  if (include !== undefined) {
    const ignored = await git(pi, root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
    const matched = await git(pi, root, ["ls-files", "--others", "--ignored", "--exclude-from=.worktreeinclude", "-z"]);
    if (ignored.code === 0 && matched.code === 0) {
      const allowed = new Set(lines0(matched.stdout));
      copied += await copyPlainFiles(root, target, lines0(ignored.stdout).filter((path) => allowed.has(path)));
    }
  }
  return copied;
}

async function provisionWorktree(pi: ExtensionAPI, cwd: string, task: string): Promise<{ target: string; copied: number; hookError?: string }> {
  const root = await repositoryRoot(pi, cwd);
  const config = await loadConfig(root);
  const repoKey = `${slugify(basename(root))}-${randomBytes(3).toString("hex")}`;
  const target = join(process.env.PI_WORKTREE_ROOT || join(homedir(), ".pi", "worktrees"), repoKey, `${slugify(task)}-${randomBytes(3).toString("hex")}`);
  await mkdir(dirname(target), { recursive: true });

  const add = await git(pi, root, ["worktree", "add", "--detach", target, "HEAD"]);
  if (add.code !== 0) throw new Error(add.stderr.trim() || "Could not create worktree");

  let copied = 0;
  try {
    const patch = await git(pi, root, ["diff", "--binary", "HEAD"]);
    if (patch.code !== 0) throw new Error(patch.stderr.trim() || "Could not capture local changes");
    if (patch.stdout) {
      const patchPath = join(dirname(target), ".seed.patch");
      await writeFile(patchPath, patch.stdout);
      const apply = await git(pi, target, ["apply", "--whitespace=nowarn", patchPath]);
      await rm(patchPath, { force: true });
      if (apply.code !== 0) throw new Error(apply.stderr.trim() || "Could not seed local changes");
    }
    copied = await seededFiles(pi, root, target);
  } catch (error) {
    await git(pi, root, ["worktree", "remove", "--force", target]);
    await rm(dirname(target), { recursive: true, force: true });
    throw error;
  }

  const hookError = await runHooks(pi, config.postCreate, target);
  return { target, copied, hookError: hookError && `postCreate hook ${hookError}; the worktree was kept` };
}

interface SessionSource {
  getSessionFile(): string | undefined;
  getEntries(): SessionEntry[];
}

export async function createInheritedSession(source: SessionSource, targetCwd: string, sessionDir?: string): Promise<string> {
  const target = SessionManager.create(targetCwd, sessionDir, { parentSession: source.getSessionFile() });
  const file = target.getSessionFile();
  const header = target.getHeader();
  if (!file || !header) throw new Error("Could not create a session for the worktree");
  const lines = [header, ...source.getEntries()].map((entry) => JSON.stringify(entry));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${lines.join("\n")}\n`, { encoding: "utf8", flag: "wx" });
  return file;
}

async function switchIntoWorktree(ctx: ExtensionCommandContext, targetPath: string): Promise<void> {
  await ctx.waitForIdle();
  const file = await createInheritedSession(ctx.sessionManager, targetPath);
  await ctx.switchSession(file, {
    withSession: async (next) => {
      next.ui.notify(`Session continued in ${targetPath}`, "info");
    },
  });
}

async function createWorktree(pi: ExtensionAPI, ctx: ExtensionCommandContext, task: string): Promise<void> {
  const { target, copied, hookError } = await provisionWorktree(pi, ctx.cwd, task);
  ctx.ui.notify(`Worktree ready: ${target}${copied ? ` (${copied} local file${copied === 1 ? "" : "s"} copied)` : ""}`, "info");
  if (hookError) ctx.ui.notify(hookError, "warning");
  if (ctx.hasUI && (await ctx.ui.confirm("Switch session into the worktree?", `Continue this conversation in ${target}`))) {
    await switchIntoWorktree(ctx, target);
  }
}

async function switchWorktree(pi: ExtensionAPI, ctx: ExtensionCommandContext, requested: string): Promise<void> {
  const root = await repositoryRoot(pi, ctx.cwd);
  let path = requested;
  if (!path) {
    if (!ctx.hasUI) throw new Error("Usage: /worktree switch <path>");
    path = (await pickWorktree(pi, ctx, root, ctx.cwd)) ?? "";
    if (!path) return;
  }
  const target = await registeredWorktree(pi, ctx, root, path);
  if (target.path === ctx.cwd) throw new Error("The session is already in that worktree");
  await switchIntoWorktree(ctx, target.path);
}

async function listWorktrees(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const root = await repositoryRoot(pi, ctx.cwd);
  const result = await git(pi, root, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not list worktrees");
  const items = parseWorktrees(result.stdout);
  ctx.ui.notify(items.map((item) => `${item.path}  ${item.branch ?? (item.detached ? "detached" : item.head?.slice(0, 8) ?? "")}`).join("\n") || "No worktrees", "info");
}

async function mergeWorktree(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  requested: string,
  autostash: boolean,
): Promise<void> {
  const currentRoot = await repositoryRoot(pi, ctx.cwd);
  let destination = currentRoot;
  let source: Worktree;

  if (!requested) {
    const listed = await git(pi, currentRoot, ["worktree", "list", "--porcelain"]);
    if (listed.code !== 0) throw new Error(listed.stderr.trim() || "Could not list worktrees");
    const worktrees = parseWorktrees(listed.stdout);
    const primary = worktrees[0];
    if (!primary) throw new Error("Could not determine the primary checkout");

    if (primary.path !== currentRoot) {
      const current = worktrees.find((item) => item.path === currentRoot);
      if (!current) throw new Error("The current checkout is not a registered worktree");
      source = current;
      destination = primary.path;
    } else {
      if (!ctx.hasUI) throw new Error("Usage: /worktree merge <path>");
      const path = (await pickWorktree(pi, ctx, currentRoot, currentRoot)) ?? "";
      if (!path) return;
      source = await registeredWorktree(pi, ctx, currentRoot, path);
    }
  } else {
    source = await registeredWorktree(pi, ctx, currentRoot, requested);
  }

  if (source.path === destination) throw new Error("Cannot merge a checkout into itself");
  const sourceDirty = await isDirty(pi, source.path);
  if (sourceDirty && !autostash) {
    const command = source.path === currentRoot
      ? "/worktree merge --autostash"
      : `/worktree merge ${source.path} --autostash`;
    throw new Error(`Commit the work inside the worktree first, or rerun \`${command}\` to preserve it temporarily`);
  }
  const destinationDirty = await isDirty(pi, destination);
  const ref = source.branch ?? source.head;
  if (!ref) throw new Error("Could not determine what to merge");

  const pending = await git(pi, destination, ["log", "--oneline", `HEAD..${ref}`]);
  if (pending.code !== 0) throw new Error(pending.stderr.trim() || "Could not compare histories");
  const commits = pending.stdout.trim().split("\n").filter(Boolean);
  if (commits.length === 0) {
    ctx.ui.notify("Nothing to merge: the worktree has no commits ahead of the destination checkout", "info");
    return;
  }
  if (!ctx.hasUI) throw new Error("Merging requires an interactive confirmation");
  const preview = commits.slice(0, 12).join("\n") + (commits.length > 12 ? `\n… ${commits.length - 12} more` : "");
  const confirmed = await ctx.ui.confirm(
    `Merge ${commits.length} commit${commits.length === 1 ? "" : "s"}?`,
    `${source.path}\n→ ${destination}\n${preview}`,
  );
  if (!confirmed) return;

  let stashedSource = false;
  if (sourceDirty) {
    const stashed = await git(pi, source.path, [
      "stash",
      "push",
      "--include-untracked",
      "--message",
      "pi-worktree source autostash",
    ]);
    if (stashed.code !== 0) throw new Error(stashed.stderr.trim() || "Could not autostash source changes");
    stashedSource = true;
  }

  let stashedDestination = false;
  if (destinationDirty) {
    const stashConfirmed = await ctx.ui.confirm(
      "Stash destination changes before merging?",
      `${destination} has uncommitted changes. They will be restored after a successful merge.`,
    );
    if (!stashConfirmed) return;
    const stashed = await git(pi, destination, [
      "stash",
      "push",
      "--include-untracked",
      "--message",
      "pi-worktree automatic merge stash",
    ]);
    if (stashed.code !== 0) throw new Error(stashed.stderr.trim() || "Could not stash destination changes");
    stashedDestination = true;
  }

  const restoreSource = async (stashRef: string): Promise<string | undefined> => {
    if (!stashedSource) return undefined;
    const restored = await git(pi, source.path, ["stash", "pop", "--index", stashRef], 60_000);
    return restored.code === 0
      ? undefined
      : ` Source changes could not be restored automatically; they remain in ${stashRef}.`;
  };

  const merged = await git(pi, destination, ["merge", ref], 60_000);
  if (merged.code !== 0) {
    const sourceRestoreNote = await restoreSource(stashedDestination ? "stash@{1}" : "stash@{0}");
    const stashNote = stashedDestination ? " Destination changes remain saved in stash@{0}." : "";
    const status = await git(pi, destination, ["status", "--porcelain"]);
    if (/^(DD|AU|UD|UA|DU|AA|UU) /m.test(status.stdout)) {
      throw new Error(
        `Merge stopped on conflicts in ${destination}. Resolve them and run \`git commit\`, or run \`git merge --abort\`.${stashNote}${sourceRestoreNote ?? ""}`,
      );
    }
    throw new Error(
      `${merged.stderr.trim() || merged.stdout.trim() || "Merge failed"}${stashNote}${sourceRestoreNote ?? ""}`,
    );
  }

  if (stashedDestination) {
    const restored = await git(pi, destination, ["stash", "pop", "--index", "stash@{0}"], 60_000);
    if (restored.code !== 0) {
      const sourceRestoreNote = await restoreSource("stash@{1}");
      throw new Error(
        `Merge succeeded, but destination changes could not be fully restored in ${destination}. The stash was kept as stash@{0}; inspect the checkout and resolve any conflicts.${sourceRestoreNote ?? ""}`,
      );
    }
  }
  const sourceRestoreNote = await restoreSource("stash@{0}");
  if (sourceRestoreNote) throw new Error(`Merge succeeded.${sourceRestoreNote}`);
  ctx.ui.notify(`Merged ${source.branch ?? ref.slice(0, 8)} into ${destination}`, "info");
  if (source.path === currentRoot) {
    ctx.ui.notify(`The current worktree remains at ${source.path}. Switch to ${destination} before removing it.`, "info");
  } else if (await ctx.ui.confirm("Remove the merged worktree?", source.path)) {
    await removeWorktree(pi, ctx, source.path);
  }
}

async function removeWorktree(pi: ExtensionAPI, ctx: ExtensionCommandContext, requested: string): Promise<void> {
  if (!requested) throw new Error("Usage: /worktree remove <path>");
  const root = await repositoryRoot(pi, ctx.cwd);
  const target = await registeredWorktree(pi, ctx, root, requested);
  if (target.path === root) throw new Error("The primary checkout cannot be removed");
  const dirty = await isDirty(pi, target.path);
  if (!ctx.hasUI) throw new Error("Removal requires an interactive confirmation");
  const confirmed = await ctx.ui.confirm("Remove worktree?", `${target.path}${dirty ? "\nUncommitted files will be lost." : ""}`);
  if (!confirmed) return;
  const config = await loadConfig(root);
  const hookError = await runHooks(pi, config.preRemove, target.path);
  if (hookError) throw new Error(`preRemove hook ${hookError}; the worktree was not removed`);
  const removed = await git(pi, root, ["worktree", "remove", ...(dirty ? ["--force"] : []), target.path]);
  if (removed.code !== 0) throw new Error(removed.stderr.trim() || "Could not remove worktree");
  await rm(dirname(target.path), { recursive: false }).catch(() => undefined);
  ctx.ui.notify(`Removed ${target.path}`, "info");
}

export default function extension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "worktree_create",
    label: "Create worktree",
    description:
      "Create a disposable, isolated git worktree of the current repository for parallel or risky work. The worktree is seeded with the current uncommitted changes, untracked files, and any ignored files matched by .worktreeinclude, and postCreate hooks from .pi/worktree.json run in it. Returns the worktree path; run commands there by using that path as the working directory. Worktree removal is human-only via /worktree remove.",
    parameters: Type.Object({
      task: Type.String({ description: "Short label for the work, used in the worktree path (e.g. \"fix oauth callback\")" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const { target, copied, hookError } = await provisionWorktree(pi, ctx.cwd, params.task);
        const text = [
          `Worktree created: ${target}`,
          copied ? `${copied} local file${copied === 1 ? "" : "s"} seeded.` : "",
          hookError ? `Warning: ${hookError}` : "",
          "Run commands there with that path as the working directory. The user can move this session there with /worktree switch.",
        ].filter(Boolean).join("\n");
        return { content: [{ type: "text", text }], details: undefined };
      } catch (error) {
        return { content: [{ type: "text", text: `Worktree creation failed: ${(error as Error).message}` }], details: undefined };
      }
    },
  });

  pi.registerCommand("worktree", {
    description: "Create, switch into, merge back, and remove isolated Git checkouts for parallel work",
    getArgumentCompletions: (prefix) => ["list", "switch", "merge", "remove"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (raw, ctx) => {
      try {
        const args = raw.trim();
        if (args === "list") return await listWorktrees(pi, ctx);
        if (args === "remove" || args.startsWith("remove ")) return await removeWorktree(pi, ctx, args.slice(6).trim());
        if (args === "switch" || args.startsWith("switch ")) return await switchWorktree(pi, ctx, args.slice(6).trim());
        if (args === "merge" || args.startsWith("merge ")) {
          const mergeArgs = args.slice(5).trim();
          const autostash = /(?:^|\s)--autostash(?=\s|$)/.test(mergeArgs);
          const requested = mergeArgs.replace(/(?:^|\s)--autostash(?=\s|$)/, " ").trim();
          return await mergeWorktree(pi, ctx, requested, autostash);
        }
        if (!ctx.hasUI && !args) throw new Error("Usage: /worktree <task>");
        const task = args || await ctx.ui.input("Worktree task", "Short name for this isolated checkout");
        if (!task?.trim()) return;
        await createWorktree(pi, ctx, task.trim());
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
}
