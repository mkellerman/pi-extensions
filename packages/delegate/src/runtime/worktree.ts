/**
 * Pi-free git worktree primitives for subagent isolation.
 *
 * Each subagent run that edits code gets a DETACHED worktree under
 * <agentDir>/subagent-worktrees/<runId>, branched from HEAD. On completion,
 * captureHandoff() snapshots the worktree's full delta (including untracked
 * files, which a plain `git diff HEAD` silently misses) as an untruncated
 * patch file; removeWorktree() tears the worktree down.
 *
 * Every git call is spawnSync with a generous timeout and never throws —
 * failures surface as error strings (or empty results) so callers can treat
 * worktree setup/teardown as best-effort.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const GIT_TIMEOUT_MS = 30_000;
// spawnSync's default stdout limit is small enough to silently break large
// handoffs. Keep a generous bound while still protecting the host process.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_SEED_FILES = 10_000;
const MAX_SEED_BYTES = 512 * 1024 * 1024;

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function git(args: string[], cwd?: string): { ok: true; stdout: string } | { ok: false; error: string } {
  try {
    const res = spawnSync('git', args, {
      ...(cwd !== undefined ? { cwd } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status !== 0) {
      return { ok: false, error: (res.stderr ?? '').trim() || `git exited with status ${res.status}` };
    }
    return { ok: true, stdout: res.stdout ?? '' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** Repo toplevel for cwd, or null when cwd isn't inside a git repo. Never throws. */
export function findRepoRoot(cwd: string): string | null {
  const res = git(['-C', cwd, 'rev-parse', '--show-toplevel']);
  return res.ok ? res.stdout.trim() || null : null;
}

/**
 * Create a detached worktree for runId at <agentDir>/subagent-worktrees/<runId>
 * from HEAD. Leftovers from a prior attempt with the same runId are removed
 * first; a failed add is retried once after pruning stale registrations.
 */
function seedCallerChanges(repoRoot: string, wtPath: string): string | null {
  const diff = git(['-C', repoRoot, 'diff', '--binary', 'HEAD']);
  if (!diff.ok) return diff.error;
  if (diff.stdout) {
    const patchPath = path.join(path.dirname(wtPath), `${path.basename(wtPath)}.seed.patch`);
    try {
      fs.writeFileSync(patchPath, diff.stdout);
      const applied = git(['-C', wtPath, 'apply', '--whitespace=nowarn', patchPath]);
      fs.rmSync(patchPath, { force: true });
      if (!applied.ok) return `failed to seed tracked caller changes: ${applied.error}`;
    } catch (err) {
      try { fs.rmSync(patchPath, { force: true }); } catch { /* best-effort */ }
      return errorMessage(err);
    }
  }

  const untracked = git(['-C', repoRoot, 'ls-files', '--others', '--exclude-standard', '-z']);
  if (!untracked.ok) return untracked.error;
  const entries = untracked.stdout.split('\0').filter(Boolean);
  if (entries.length > MAX_SEED_FILES) return `caller snapshot has too many untracked files (${entries.length}; max ${MAX_SEED_FILES})`;
  let totalBytes = 0;
  for (const relative of entries) {
    const source = path.resolve(repoRoot, relative);
    const target = path.resolve(wtPath, relative);
    if (!source.startsWith(path.resolve(repoRoot) + path.sep) || !target.startsWith(path.resolve(wtPath) + path.sep)) return `untracked path escapes repository: ${relative}`;
    try {
      const stat = fs.lstatSync(source);
      if (!stat.isFile()) return `unsupported untracked file type: ${relative}`;
      totalBytes += stat.size;
      if (totalBytes > MAX_SEED_BYTES) return `caller snapshot is too large (${totalBytes} bytes; max ${MAX_SEED_BYTES})`;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    } catch (err) {
      return `failed to seed untracked caller file ${relative}: ${errorMessage(err)}`;
    }
  }
  return null;
}

export function addWorktree(repoRoot: string, runId: string): { path: string } | { error: string } {
  // runId normally comes from randomUUID(), but this primitive is exported and
  // may be called with untrusted input. A path component here must never turn
  // into an escape from the managed worktree directory.
  if (
    typeof runId !== 'string' ||
    runId.length === 0 ||
    runId === '.' ||
    runId === '..' ||
    runId !== path.basename(runId) ||
    runId.includes('\\') ||
    runId.includes('/')
  ) {
    return { error: 'invalid worktree run id' };
  }
  const root = path.resolve(path.join(agentDir(), 'subagent-worktrees'));
  const wtPath = path.resolve(root, runId);
  if (!wtPath.startsWith(root + path.sep)) return { error: 'worktree path escapes managed root' };
  try {
    fs.mkdirSync(root, { recursive: true });
    if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
  } catch (err) {
    return { error: errorMessage(err) };
  }

  let res = git(['-C', repoRoot, 'worktree', 'add', '--detach', wtPath, 'HEAD']);
  if (!res.ok) {
    // Clear whatever the failed attempt left behind and forget any stale
    // worktree registration for the path, then retry exactly once.
    try {
      fs.rmSync(wtPath, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    git(['-C', repoRoot, 'worktree', 'prune']);
    res = git(['-C', repoRoot, 'worktree', 'add', '--detach', wtPath, 'HEAD']);
  }
  if (!res.ok) return { error: res.error };
  const seedError = seedCallerChanges(repoRoot, wtPath);
  if (seedError) {
    removeWorktree(repoRoot, wtPath);
    return { error: seedError };
  }
  const staged = git(['-C', wtPath, 'add', '-A']);
  if (!staged.ok) {
    removeWorktree(repoRoot, wtPath);
    return { error: `failed to stage caller baseline: ${staged.error}` };
  }
  const baseline = git([
    '-C', wtPath, '-c', 'user.name=pi-delegate', '-c', 'user.email=delegate@localhost',
    'commit', '--no-gpg-sign', '--allow-empty', '-m', 'pi-delegate caller baseline',
  ]);
  if (!baseline.ok) {
    removeWorktree(repoRoot, wtPath);
    return { error: `failed to commit caller baseline: ${baseline.error}` };
  }
  return { path: wtPath };
}

/**
 * Snapshot the worktree's full delta against HEAD. Stages everything first
 * (`git add -A`) so UNTRACKED files are captured in the cached diff — the fix
 * for `git diff HEAD` missing newly created files. The patch is written
 * UNTRUNCATED to patchPath; when nothing changed, no file is written and the
 * returned patchPath is null.
 */
export interface HandoffResult {
  status: string;
  patchPath: string | null;
  changedFiles: number;
  error?: string;
}

export function captureHandoff(worktreePath: string, patchPath: string): HandoffResult {
  const added = git(['-C', worktreePath, 'add', '-A']);
  if (!added.ok) return { status: '', patchPath: null, changedFiles: 0, error: `failed to stage handoff: ${added.error}` };
  const statusRes = git(['-C', worktreePath, 'status', '--porcelain']);
  if (!statusRes.ok) return { status: '', patchPath: null, changedFiles: 0, error: `failed to inspect handoff: ${statusRes.error}` };
  const status = statusRes.stdout;
  const changedFiles = status.split('\n').filter((line) => line.trim() !== '').length;
  if (changedFiles === 0) return { status, patchPath: null, changedFiles };
  const diff = git(['-C', worktreePath, 'diff', '--cached', '--binary', 'HEAD']);
  if (!diff.ok) return { status, patchPath: null, changedFiles, error: `failed to capture handoff diff: ${diff.error}` };
  if (diff.stdout === '') return { status, patchPath: null, changedFiles, error: 'handoff has changed files but produced an empty staged diff' };
  try {
    fs.mkdirSync(path.dirname(patchPath), { recursive: true });
    fs.writeFileSync(patchPath, diff.stdout);
    return { status, patchPath, changedFiles };
  } catch (err) {
    return { status, patchPath: null, changedFiles, error: `failed to write handoff patch: ${errorMessage(err)}` };
  }
}

/** True when a path is contained in the managed subagent worktree root. */
export function isManagedWorktreePath(wtPath: string): boolean {
  if (typeof wtPath !== 'string' || wtPath.length === 0 || wtPath.includes('\0')) return false;
  const root = path.resolve(path.join(agentDir(), 'subagent-worktrees'));
  const resolved = path.resolve(wtPath);
  return resolved.startsWith(root + path.sep);
}

/**
 * Remove a worktree. Prefers `git worktree remove --force` when repoRoot is a
 * live repo (keeps git's worktree registry clean); falls back to rmSync.
 * Never throws.
 */
export function removeWorktree(repoRoot: string | null, wtPath: string): void {
  if (!isManagedWorktreePath(wtPath)) return;
  try {
    if (repoRoot !== null && findRepoRoot(repoRoot) !== null) {
      const res = git(['-C', repoRoot, 'worktree', 'remove', '--force', wtPath]);
      if (res.ok) return;
    }
    fs.rmSync(wtPath, { recursive: true, force: true });
  } catch {
    // cleanup must never throw
  }
}
