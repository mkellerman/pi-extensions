import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export const MAX_CHECKPOINTS = 100;

export type FilePreimage = {
  path: string;
  existed: boolean;
  data?: string;
  mode?: number;
};

export type Checkpoint = {
  promptId: string;
  prompt: string;
  timestamp: number;
  files: FilePreimage[];
};

export type CaptureResult = { preimage: FilePreimage } | { warning: string };

function scopedPath(cwd: string, path: string): string {
  const root = resolve(cwd);
  const absolute = resolve(root, path.replace(/^@/, ""));
  const offset = relative(root, absolute);
  if (offset === ".." || offset.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(offset)) {
    throw new Error(`Restore target is outside session scope: ${absolute}`);
  }
  return absolute;
}

async function assertSafeAncestors(root: string, path: string): Promise<void> {
  const target = scopedPath(root, path);
  const offset = relative(resolve(root), target);
  let current = resolve(root);
  const rootInfo = await lstat(current);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error(`Unsafe session scope: ${current}`);
  for (const part of offset.split(/[\\/]/).filter(Boolean)) {
    current = resolve(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error(`Unsafe symlink ancestor: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function capturePreimage(cwd: string, path: string): Promise<CaptureResult> {
  let absolute: string;
  try {
    absolute = scopedPath(cwd, path);
    await assertSafeAncestors(cwd, absolute);
  } catch (error) {
    return { warning: (error as Error).message };
  }
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) return { warning: `Skipped symlink: ${absolute}` };
    if (!info.isFile()) return { warning: `Skipped non-regular file: ${absolute}` };
    if (info.nlink !== 1) return { warning: `Skipped hardlinked file: ${absolute}` };
    return {
      preimage: {
        path: absolute,
        existed: true,
        data: (await readFile(absolute)).toString("base64"),
        mode: info.mode & 0o7777,
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { preimage: { path: absolute, existed: false } };
    return { warning: `Could not checkpoint ${absolute}: ${(error as Error).message}` };
  }
}

async function validateRestoreTarget(root: string, file: FilePreimage): Promise<void> {
  const absolute = scopedPath(root, file.path);
  if (absolute !== file.path) throw new Error(`Restore target is not canonical: ${file.path}`);
  await assertSafeAncestors(root, absolute);
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error(`Unsafe restore target: ${absolute}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function applyPreimage(root: string, file: FilePreimage): Promise<void> {
  await assertSafeAncestors(root, file.path);
  if (!file.existed) {
    await rm(file.path, { force: true });
    return;
  }
  await mkdir(dirname(file.path), { recursive: true });
  await assertSafeAncestors(root, file.path);
  await writeFile(file.path, Buffer.from(file.data ?? "", "base64"), { mode: file.mode });
  if (file.mode !== undefined) await chmod(file.path, file.mode);
}

export async function captureCurrent(root: string, files: FilePreimage[]): Promise<FilePreimage[]> {
  const captured: FilePreimage[] = [];
  for (const file of files) {
    const result = await capturePreimage(root, file.path);
    if ("warning" in result) throw new Error(result.warning);
    captured.push(result.preimage);
  }
  return captured;
}

export async function restorePreimages(root: string, files: FilePreimage[]): Promise<void> {
  for (const file of files) await validateRestoreTarget(root, file);
  const rollback = await captureCurrent(root, files);
  try {
    for (const file of files) await applyPreimage(root, file);
  } catch (error) {
    for (const file of [...rollback].reverse()) {
      try { await applyPreimage(root, file); } catch { /* preserve the original mutation error */ }
    }
    throw error;
  }
}

export function retainLatest(checkpoints: Checkpoint[]): Checkpoint[] {
  return checkpoints.slice(-MAX_CHECKPOINTS);
}

export function mergeCheckpoint(checkpoints: Checkpoint[], update: Checkpoint): Checkpoint[] {
  const existing = checkpoints.find((checkpoint) => checkpoint.promptId === update.promptId);
  if (existing) {
    for (const file of update.files) if (!existing.files.some((item) => item.path === file.path)) existing.files.push(file);
    return retainLatest(checkpoints);
  }
  return retainLatest([...checkpoints, { ...update, files: [...update.files] }]);
}

export function filesToRestore(checkpoints: Checkpoint[], promptId: string, promptOrder?: string[]): FilePreimage[] {
  const selected = promptOrder?.indexOf(promptId);
  const relevant = selected === undefined
    ? checkpoints.slice(checkpoints.findIndex((checkpoint) => checkpoint.promptId === promptId))
    : checkpoints.filter((checkpoint) => (promptOrder ?? []).indexOf(checkpoint.promptId) >= selected);
  if (selected === undefined && relevant.length > 0 && relevant[0]?.promptId !== promptId) return [];
  const files = new Map<string, FilePreimage>();
  for (const checkpoint of relevant) for (const file of checkpoint.files) if (!files.has(file.path)) files.set(file.path, file);
  return [...files.values()];
}

export const sidecarPath = (sessionFile: string): string => `${sessionFile}.rewind.json`;

function isFilePreimage(value: unknown): value is FilePreimage {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<FilePreimage>;
  return typeof file.path === "string"
    && typeof file.existed === "boolean"
    && (!file.existed || (typeof file.data === "string" && Buffer.from(file.data, "base64").toString("base64") === file.data))
    && (file.mode === undefined || (Number.isInteger(file.mode) && file.mode >= 0 && file.mode <= 0o7777));
}

function isCheckpoint(value: unknown): value is Checkpoint {
  if (!value || typeof value !== "object") return false;
  const checkpoint = value as Partial<Checkpoint>;
  return typeof checkpoint.promptId === "string"
    && typeof checkpoint.prompt === "string"
    && typeof checkpoint.timestamp === "number"
    && Array.isArray(checkpoint.files)
    && checkpoint.files.every(isFilePreimage);
}

export async function loadSidecar(sessionFile: string): Promise<Checkpoint[]> {
  const parsed = JSON.parse(await readFile(sidecarPath(sessionFile), "utf8"));
  if (!Array.isArray(parsed) || !parsed.every(isCheckpoint)) throw new Error("checkpoint sidecar is malformed");
  return retainLatest(parsed);
}

export async function saveSidecar(sessionFile: string, checkpoints: Checkpoint[]): Promise<void> {
  const path = sidecarPath(sessionFile);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(retainLatest(checkpoints)), { mode: 0o600 });
  await rename(temporary, path);
}
