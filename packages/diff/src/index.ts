import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";

const MAX_FILES = 50;
const MAX_PATCH_BYTES = 1024 * 1024;

type Mode = "worktree" | "branch";
type DiffFile = { path: string; added: number; removed: number; patch: string; binary: boolean; omitted?: string };
type Snapshot = { mode: Mode; label: string; files: DiffFile[]; omittedFiles: number };

function splitPatch(patch: string): Map<string, string> {
  const result = new Map<string, string>();
  const chunks = patch.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const header = chunk.slice(0, chunk.indexOf("\n"));
    const match = header.match(/^a\/(.+?) b\/(.+)$/);
    if (match) result.set(match[2], `diff --git ${chunk}`);
  }
  return result;
}

function parseNumstat(output: string): Array<{ path: string; added: number; removed: number; binary: boolean }> {
  return output.split("\0").filter(Boolean).flatMap((record) => {
    const match = record.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
    if (!match) return [];
    return [{ path: match[3], added: match[1] === "-" ? 0 : Number(match[1]), removed: match[2] === "-" ? 0 : Number(match[2]), binary: match[1] === "-" }];
  });
}

async function git(pi: ExtensionAPI, cwd: string, args: string[]) {
  return pi.exec("git", args, { cwd, timeout: 5000 });
}

async function defaultBase(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
  const remote = await git(pi, cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (remote.code === 0 && remote.stdout.trim()) return remote.stdout.trim();
  for (const candidate of ["main", "master"]) {
    if ((await git(pi, cwd, ["rev-parse", "--verify", "--quiet", candidate])).code === 0) return candidate;
  }
  return undefined;
}

async function collect(pi: ExtensionAPI, cwd: string, mode: Mode): Promise<Snapshot> {
  if ((await git(pi, cwd, ["rev-parse", "--is-inside-work-tree"])).code !== 0) throw new Error("This directory is not inside a Git worktree.");

  let range = "HEAD";
  let label = "Uncommitted changes";
  if (mode === "branch") {
    const base = await defaultBase(pi, cwd);
    if (base) {
      const mergeBase = await git(pi, cwd, ["merge-base", "HEAD", base]);
      if (mergeBase.code === 0) range = mergeBase.stdout.trim();
      label = `Branch changes vs ${base}`;
    } else {
      label = "Branch changes vs HEAD (no default branch found)";
    }
  }

  const args = ["diff", "--no-ext-diff", "--no-color", range];
  const [stats, patchResult] = await Promise.all([
    git(pi, cwd, [...args, "--numstat", "-z"]),
    git(pi, cwd, [...args, "--patch", "--find-renames"]),
  ]);
  if (stats.code !== 0 || patchResult.code !== 0) throw new Error((stats.stderr || patchResult.stderr || "Git could not produce a diff.").trim());

  const records = parseNumstat(stats.stdout);
  if (mode === "worktree") {
    const untracked = await git(pi, cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const path of untracked.stdout.split("\0").filter(Boolean)) {
      const body = await git(pi, cwd, ["diff", "--no-index", "--no-color", "--", "/dev/null", path]);
      const text = body.stdout;
      const added = text.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
      records.push({ path, added, removed: 0, binary: /Binary files .* differ/.test(text) });
      patchResult.stdout += `\n${text}`;
    }
  }

  const patches = splitPatch(patchResult.stdout);
  const visible = records.slice(0, MAX_FILES).map((file) => {
    const patch = patches.get(file.path) ?? "";
    const bytes = Buffer.byteLength(patch);
    return { ...file, patch: bytes > MAX_PATCH_BYTES ? "" : patch, omitted: bytes > MAX_PATCH_BYTES ? "Patch omitted because this file exceeds 1 MB." : undefined };
  });
  return { mode, label, files: visible, omittedFiles: Math.max(0, records.length - visible.length) };
}

class DiffViewer extends Container {
  private selected = 0;
  private offset = 0;
  private detail = false;
  private loading = false;
  private error?: string;
  private snapshot: Snapshot;

  constructor(
    initial: Snapshot,
    private readonly load: (mode: Mode) => Promise<Snapshot>,
    private readonly theme: any,
    private readonly keys: any,
    private readonly done: () => void,
  ) {
    super();
    this.snapshot = initial;
    this.renderView();
  }

  get focused() { return true; }
  set focused(_value: boolean) {}

  handleInput(key: string) {
    if (this.keys.matches(key, "tui.select.cancel")) {
      if (this.detail) { this.detail = false; this.offset = 0; this.renderView(); } else this.done();
      return;
    }
    if (key === "tab" || key === "left" || key === "right") { void this.switchMode(); return; }
    if (this.keys.matches(key, "tui.select.confirm") && this.snapshot.files.length) { this.detail = true; this.offset = 0; this.renderView(); return; }
    const delta = this.keys.matches(key, "tui.select.up") ? -1 : this.keys.matches(key, "tui.select.down") ? 1 : 0;
    if (!delta) return;
    if (this.detail) this.offset = Math.max(0, this.offset + delta);
    else this.selected = Math.max(0, Math.min(this.snapshot.files.length - 1, this.selected + delta));
    this.renderView();
  }

  private async switchMode() {
    if (this.loading) return;
    this.loading = true;
    this.renderView();
    try {
      this.snapshot = await this.load(this.snapshot.mode === "worktree" ? "branch" : "worktree");
      this.selected = 0;
      this.offset = 0;
      this.detail = false;
      this.error = undefined;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      this.renderView();
    }
  }

  private renderView() {
    this.clear();
    const { files, label, omittedFiles } = this.snapshot;
    const added = files.reduce((sum, file) => sum + file.added, 0);
    const removed = files.reduce((sum, file) => sum + file.removed, 0);
    this.addChild(new Text(this.theme.bold(label), 0, 0));
    this.addChild(new Text(this.theme.fg("muted", `${files.length + omittedFiles} files  ${this.theme.fg("success", `+${added}`)} ${this.theme.fg("error", `-${removed}`)}`), 0, 0));
    this.addChild(new Spacer(1));

    if (this.loading) this.addChild(new Text(this.theme.fg("muted", "Refreshing…"), 0, 0));
    else if (this.error) this.addChild(new Text(this.theme.fg("error", this.error), 0, 0));
    else if (!files.length) this.addChild(new Text(this.theme.fg("muted", "Nothing changed for this comparison."), 0, 0));
    else if (this.detail) this.renderDetail(files[this.selected]);
    else this.renderList(files, omittedFiles);

    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.fg("muted", this.detail ? "↑/↓ scroll   Esc back   Tab change comparison" : "↑/↓ select   Enter open   Tab change comparison   Esc close"), 0, 0));
  }

  private renderList(files: DiffFile[], omitted: number) {
    const start = Math.max(0, Math.min(this.selected - 5, files.length - 10));
    for (let i = start; i < Math.min(files.length, start + 10); i++) {
      const file = files[i];
      const marker = i === this.selected ? this.theme.fg("accent", "›") : " ";
      const path = i === this.selected ? this.theme.fg("accent", file.path) : file.path;
      this.addChild(new Text(`${marker} ${path}  ${this.theme.fg("success", `+${file.added}`)} ${this.theme.fg("error", `-${file.removed}`)}`, 0, 0));
    }
    if (omitted) this.addChild(new Text(this.theme.fg("muted", `… ${omitted} additional files (details capped at ${MAX_FILES})`), 0, 0));
  }

  private renderDetail(file: DiffFile) {
    this.addChild(new Text(this.theme.bold(file.path), 0, 0));
    if (file.binary) { this.addChild(new Text(this.theme.fg("muted", "Binary content changed."), 0, 0)); return; }
    if (file.omitted) { this.addChild(new Text(this.theme.fg("warning", file.omitted), 0, 0)); return; }
    const lines = file.patch.split("\n");
    for (const line of lines.slice(this.offset, this.offset + 24)) {
      const color = line.startsWith("+") && !line.startsWith("+++") ? "success" : line.startsWith("-") && !line.startsWith("---") ? "error" : line.startsWith("@@") ? "accent" : "text";
      this.addChild(new Text(this.theme.fg(color, line), 0, 0));
    }
    if (this.offset + 24 < lines.length) this.addChild(new Text(this.theme.fg("muted", `… ${lines.length - this.offset - 24} more lines`), 0, 0));
  }
}

async function showDiff(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
  if (ctx.mode !== "tui") { ctx.ui.notify("The diff viewer requires interactive mode.", "warning"); return; }
  const mode: Mode = /\b(branch|base)\b/i.test(args) ? "branch" : "worktree";
  try {
    const initial = await collect(pi, ctx.cwd, mode);
    await ctx.ui.custom<void>((_tui, theme, keybindings, done) => new DiffViewer(initial, (next) => collect(pi, ctx.cwd, next), theme, keybindings, done));
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("diff", {
    description: "Browse changed files and patches",
    handler: (args, ctx) => showDiff(pi, args, ctx),
  });
}
