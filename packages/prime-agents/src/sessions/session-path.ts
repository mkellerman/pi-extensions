import * as fs from 'node:fs';
import * as path from 'node:path';

export type SessionPathValidation = { ok: true; path: string } | { ok: false; error: string };

/** Validate an artifact-derived session path immediately before authority use. */
export function validateSessionFile(sessionFile: string, agentDir: string): SessionPathValidation {
  if (!sessionFile || !sessionFile.endsWith('.jsonl')) return { ok: false, error: 'Session path must be a .jsonl file.' };
  const sessionsRoot = path.resolve(agentDir, 'sessions');
  const candidate = path.resolve(sessionFile);
  const relative = path.relative(sessionsRoot, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { ok: false, error: 'Session path is outside the Pi session catalog.' };
  }
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, error: 'Session path is not a regular non-symlink file.' };
    const realRoot = fs.realpathSync(sessionsRoot);
    const realCandidate = fs.realpathSync(candidate);
    const realRelative = path.relative(realRoot, realCandidate);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      return { ok: false, error: 'Resolved session path escapes the Pi session catalog.' };
    }
    return { ok: true, path: realCandidate };
  } catch {
    return { ok: false, error: 'Session file does not exist or cannot be inspected.' };
  }
}
