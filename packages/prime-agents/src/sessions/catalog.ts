import * as fs from 'node:fs';
import * as path from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { readRunArtifacts, type RunArtifact } from '../runtime/subagents.js';

/** The coarse activity state of a persisted pi session. */
export type SessionLifecycle = 'running' | 'idle' | 'inactive';

export interface SessionCatalogRecord {
  /** Canonical file path when a session file exists; otherwise its session id. */
  identity: string;
  sessionFile: string;
  sessionId?: string;
  parentSession?: string;
  cwd?: string;
  name?: string;
  /** The first user message with text, if the transcript has one. */
  firstPrompt?: string;
  /** Alias retained for callers which use pi's session-picker terminology. */
  firstMessage?: string;
  createdAt: number;
  modifiedAt: number;
  lifecycle: SessionLifecycle;
  /** Equal to lifecycle. This makes the classification explicit for status views. */
  status: SessionLifecycle;
  artifacts: RunArtifact[];
  children: SessionCatalogRecord[];
}

export interface ScanSessionCatalogOptions {
  /** Defaults to getAgentDir()/sessions. */
  sessionsRoot?: string;
  /** Defaults to getAgentDir()/subagent-runs. Set null to avoid disk artifacts. */
  artifactsRoot?: string | null;
  /** Persisted artifacts to use instead of reading artifactsRoot. */
  persistedArtifacts?: readonly RunArtifact[];
  /** In-process records take precedence over records with the same runId. */
  liveArtifacts?: readonly RunArtifact[];
  now?: number;
  /** How long a session without an active run remains idle. */
  idleAfterMs?: number;
  /** How long a session remains idle before becoming inactive. */
  inactiveAfterMs?: number;
}

const DEFAULT_IDLE_AFTER_MS = 5 * 60 * 1000;
const DEFAULT_INACTIVE_AFTER_MS = 30 * 60 * 1000;

function timestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type?: unknown; text?: unknown } => !!part && typeof part === 'object')
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join(' ')
    .trim();
}

function canonical(file: string): string {
  return path.resolve(file);
}

function isSessionHeader(value: unknown): value is { type: 'session'; id?: unknown; cwd?: unknown; parentSession?: unknown; timestamp?: unknown } {
  return !!value && typeof value === 'object' && (value as { type?: unknown }).type === 'session';
}

function readSession(file: string, now: number, idleAfterMs: number, inactiveAfterMs: number): SessionCatalogRecord | undefined {
  let stat: fs.Stats;
  let lines: string;
  try {
    stat = fs.statSync(file);
    if (!stat.isFile()) return undefined;
    lines = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }

  let header: { type: 'session'; id?: unknown; cwd?: unknown; parentSession?: unknown; timestamp?: unknown } | undefined;
  let name: string | undefined;
  let firstPrompt: string | undefined;
  let createdAt: number | undefined;
  let modifiedAt: number | undefined;
  for (const line of lines.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!header) {
      if (isSessionHeader(entry)) {
        header = entry;
        createdAt = timestamp(entry.timestamp);
        modifiedAt = createdAt;
      }
      continue;
    }
    const entryTime = timestamp(entry?.timestamp);
    if (entryTime !== undefined) modifiedAt = Math.max(modifiedAt ?? 0, entryTime);
    if (entry?.type === 'session_info') {
      const candidate = typeof entry.name === 'string' ? entry.name.trim() : '';
      name = candidate || undefined;
      continue;
    }
    if (entry?.type !== 'message' || !entry.message || typeof entry.message !== 'object') continue;
    const messageTime = timestamp(entry.message.timestamp);
    if (messageTime !== undefined) modifiedAt = Math.max(modifiedAt ?? 0, messageTime);
    if (!firstPrompt && entry.message.role === 'user') {
      const text = textFromContent(entry.message.content);
      if (text) firstPrompt = text;
    }
  }
  if (!header) return undefined;

  const filePath = canonical(file);
  const fileTime = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : now;
  createdAt ??= Number.isFinite(stat.birthtimeMs) ? stat.birthtimeMs : fileTime;
  modifiedAt ??= fileTime;
  const age = Math.max(0, now - modifiedAt);
  const lifecycle: SessionLifecycle = age <= idleAfterMs
    ? 'idle'
    : age <= inactiveAfterMs
      ? 'idle'
      : 'inactive';
  const sessionId = typeof header.id === 'string' && header.id ? header.id : undefined;
  return {
    identity: filePath || sessionId || filePath,
    sessionFile: filePath,
    ...(sessionId ? { sessionId } : {}),
    ...(typeof header.parentSession === 'string' && header.parentSession ? { parentSession: header.parentSession } : {}),
    ...(typeof header.cwd === 'string' && header.cwd ? { cwd: header.cwd } : {}),
    ...(name ? { name } : {}),
    ...(firstPrompt ? { firstPrompt, firstMessage: firstPrompt } : {}),
    createdAt,
    modifiedAt,
    lifecycle,
    status: lifecycle,
    artifacts: [],
    children: [],
  };
}

function mergedArtifacts(persisted: readonly RunArtifact[], live: readonly RunArtifact[]): RunArtifact[] {
  const byId = new Map<string, RunArtifact>();
  for (const artifact of persisted) if (artifact && typeof artifact.runId === 'string') byId.set(artifact.runId, artifact);
  for (const artifact of live) if (artifact && typeof artifact.runId === 'string') byId.set(artifact.runId, artifact);
  return [...byId.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/**
 * Attach run records to their owning session and/or mirrored child session.
 * Input records are not mutated. Live records should already have precedence
 * over persisted records (scanSessionCatalog does this automatically).
 */
export function mergeSessionCatalog(
  runs: readonly RunArtifact[],
  sessions: readonly SessionCatalogRecord[],
): SessionCatalogRecord[] {
  const result: SessionCatalogRecord[] = sessions.map((session): SessionCatalogRecord => ({
    ...session,
    artifacts: [],
    children: [],
  }));
  const byFile = new Map(result.map((session) => [canonical(session.sessionFile), session]));
  const uniqueRuns = new Map<string, RunArtifact>();
  for (const run of runs) {
    if (run && typeof run.runId === 'string') uniqueRuns.set(run.runId, run);
  }
  for (const run of uniqueRuns.values()) {
    if (!run || typeof run.runId !== 'string') continue;
    const targets = new Set<SessionCatalogRecord>();
    for (const file of [run.ownerSession, run.sessionFile]) {
      if (typeof file !== 'string' || !file) continue;
      const target = byFile.get(canonical(file));
      if (target) targets.add(target);
    }
    for (const target of targets) target.artifacts.push(run);
  }
  for (const session of result) {
    session.artifacts.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    if (session.artifacts.some((run) => run.status === 'queued' || run.status === 'running')) {
      session.lifecycle = 'running';
      session.status = 'running';
    }
  }
  const byIdentity = new Map(result.map((session) => [session.identity, session]));
  for (const session of result) {
    if (!session.parentSession) continue;
    const parent = byFile.get(canonical(session.parentSession)) ?? byIdentity.get(session.parentSession);
    if (parent && parent !== session) parent.children.push(session);
  }
  for (const session of result) session.children.sort((a, b) => a.modifiedAt - b.modifiedAt || a.identity.localeCompare(b.identity));
  return result;
}

/** Scan Pi's session JSONL files and return a defensive, relationship-aware catalog. */
export function scanSessionCatalog(options: ScanSessionCatalogOptions = {}): SessionCatalogRecord[] {
  const sessionsRoot = options.sessionsRoot ?? path.join(getAgentDir(), 'sessions');
  const now = options.now ?? Date.now();
  const idleAfterMs = Math.max(0, options.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS);
  const inactiveAfterMs = Math.max(idleAfterMs, options.inactiveAfterMs ?? DEFAULT_INACTIVE_AFTER_MS);
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(file);
    }
  };
  visit(sessionsRoot);
  const sessions = files.map((file) => readSession(file, now, idleAfterMs, inactiveAfterMs)).filter((x): x is SessionCatalogRecord => !!x);
  sessions.sort((a, b) => b.modifiedAt - a.modifiedAt || a.identity.localeCompare(b.identity));
  const persisted = options.persistedArtifacts ?? (options.artifactsRoot === null ? [] : readRunArtifacts(options.artifactsRoot ?? path.join(getAgentDir(), 'subagent-runs')));
  const runs = mergedArtifacts(persisted, options.liveArtifacts ?? []);
  return mergeSessionCatalog(runs, sessions);
}
