/**
 * In-process subagent runtime for pi extensions.
 *
 * Spawns focused child agent sessions through pi's SDK (`createAgentSession`)
 * — no subprocesses, no dependency on pi-subagents. Because pi's extension
 * loader aliases `@earendil-works/*` imports to the running host, children are
 * always version-matched to the pi that loaded the extension.
 *
 * Design rules baked in:
 * - Hermetic by default: no user extensions, skills, prompt templates, themes,
 *   or context files load into a child unless explicitly requested via
 *   `extensionPaths` / `skillPaths` / `includeContextFiles`.
 * - Tool scoping is by construction: a child gets exactly the allowlisted
 *   built-in tools plus the closure supervisor tool (when requested). A child
 *   cannot spawn children of its own — no spawn capability exists as a tool.
 * - `spawn()` never rejects. Failures are typed:
 *   'crashed' | 'empty' | 'schema_invalid' | 'aborted'.
 * - The ecosystem recursion guard is honored, not namespaced: when
 *   PI_SUBAGENT_DEPTH / PI_SUBAGENT_CHILD are present (we are inside a
 *   pi-subagents child), spawning is refused.
 *
 * Proven by spike before implementation: hermetic loader, tool allowlists,
 * closure supervisor round-trip, streaming, ~2ms abort, and model/auth
 * inheritance all verified against pi 0.84.1.
 */

import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { addWorktree, captureHandoff, findRepoRoot, removeWorktree } from './worktree.js';
import type { ToolCallSnapshot } from '../diagnostics.js';
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { sanitizeTerminalString } from '../sanitize.js';

// ── Public types ───────────────────────────────────────────────────────────

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const TOKEN_ACCOUNTING_POLICIES = ['provider-total', 'uncached', 'input-output'] as const;

export interface SupervisorRequest {
  message: string;
  reason?: string | undefined;
}

export type SupervisorHandler = (request: SupervisorRequest) => string | Promise<string>;

/**
 * Parse the editor `&` dispatch prefix: `&<agent> <prompt>`. The first token is
 * the agent type only when a prompt follows it (`&scout` alone is the prompt
 * 'scout', not an agent). Returns null when there is no dispatchable prompt.
 */
export function parseAmpDispatch(text: string): { agentType?: string; prompt: string } | null {
  if (!text.startsWith('&')) return null;
  const rest = text.slice(1);
  const sp = rest.search(/\s/);
  let agentType: string | undefined;
  let prompt: string;
  if (sp === -1) {
    prompt = rest.trim();
  } else {
    agentType = rest.slice(0, sp) || undefined; // `& foo` — no agent token
    prompt = rest.slice(sp + 1).trim();
  }
  if (!prompt && agentType) {
    prompt = agentType;
    agentType = undefined;
  }
  if (!prompt) return null;
  return agentType ? { agentType, prompt } : { prompt };
}

export interface SpawnOptions {
  /** The task prompt sent to the child. */
  prompt: string;
  /** Registry label (e.g. 'reviewer', 'member-A'). Purely informational. */
  agent?: string;
  /**
   * Model spec ('provider/id', optionally with a ':thinking' suffix) resolved
   * against the user's configured models/auth. Omit to use pi's default
   * resolution (session settings, else first available).
   */
  model?: string;
  /** Appended to pi's default system prompt (like --append-system-prompt). */
  systemPrompt?: string;
  /** Replace pi's default system prompt entirely instead of appending. */
  replaceSystemPrompt?: boolean;
  /**
   * Built-in tool allowlist. undefined = pi defaults (read, bash, edit,
   * write); [] = no tools; [...] = exactly those. The supervisor tool (when
   * `onSupervisorRequest` is set) is always added automatically.
   */
  tools?: string[];
  /** Add a bounded, argv-safe ripgrep tool for read-only inspection. */
  safeSearch?: boolean;
  /** Optional read roots. Undefined means unrestricted; entries are resolved under cwd and checked via realpath. */
  readRoots?: string[];
  /** Optional search roots. Undefined means unrestricted; entries are resolved under cwd and checked via realpath. */
  searchRoots?: string[];
  /** Optional roots applying to both runtime read and delegate_search. Undefined means unrestricted. */
  allowedPaths?: string[];
  /** Thinking level: off | minimal | low | medium | high | xhigh | max. */
  thinkingLevel?: string;
  /** Explicit extension file paths to load into the child (hermetic otherwise). */
  extensionPaths?: string[];
  /** Register and persist this child as a relay participant. */
  relayEnabled?: boolean;
  /** Explicit SKILL.md paths to load into the child (hermetic otherwise). */
  skillPaths?: string[];
  /** Load AGENTS.md / project context files. Default false. */
  includeContextFiles?: boolean;
  /**
   * TypeBox schema for the child's final message. The final text is parsed
   * as JSON (fences stripped) and validated; failures produce
   * kind: 'schema_invalid' — distinct from a schema-valid answer that
   * merely reports failure inside its fields.
   */
  outputSchema?: TSchema;
  /**
   * Parent-side supervisor channel. When set, the child gets a
   * `<namespace>_contact_supervisor` tool whose calls invoke this handler
   * and return its string as the tool result. In-process closure — no
   * filesystem, no polling.
   */
  onSupervisorRequest?: SupervisorHandler;
  /** Working directory for the child's tools. Default: process.cwd(). */
  cwd?: string;
  /** Wall-clock limit. Default 15 minutes; pass 0 to disable. */
  timeoutMs?: number;
  /** Aborts the child session (session.abort()) when fired. */
  signal?: AbortSignal;
  /** Receives cumulative usage after each completed assistant response. */
  onUsage?: (usage: SpawnUsage) => void;
  /** Receives live turns/toolCalls/lastActivity plus cumulative usage telemetry. */
  onTelemetry?: (telemetry: SpawnTelemetry) => void;
  /** Token accounting policy used for maxTokens and soft threshold checks. Default: provider-total. */
  tokenAccounting?: TokenAccountingPolicy;
  /** Soft budget threshold percentages/fractions. Default: 50/75/90. Disable with []. */
  budgetThresholds?: number[];
  /** Abort after cumulative provider-reported tokens exceed this budget. */
  maxTokens?: number;
  /** Abort after cumulative provider-reported cost in USD exceeds this budget. */
  maxCostUsd?: number;
  /**
   * Run the child in an isolated git worktree (~/.pi/agent/subagent-worktrees/<runId>,
   * detached from HEAD at spawn time). The child's writes never touch the caller's
   * working tree; on settle, the full change set (INCLUDING untracked files, via
   * `git add -A` + `git diff --cached`) is captured to `<runId>.patch` next to the
   * run artifact and recorded on RunRecord.worktree. Merge-back is the caller's
   * decision — central integration, not auto-merge. Fails fast (kind 'crashed')
   * when cwd is not inside a git repository.
   */
  worktree?: boolean;
  /** Owning pi session file used to group the run in operational fleet views. */
  ownerSession?: string;
  /** Logical dispatch group metadata, when the parent used grouped tasks. */
  taskGroupId?: string;
  parentTaskGroupId?: string;
  taskGroupLabel?: string;
  /**
   * Owning pi session file path. When set, the run is ALSO persisted as a
   * standard pi session JSONL via the real `SessionManager` into the default
   * sessions dir (~/.pi/agent/sessions/<encoded-cwd>/), with `parentSession`
   * set to this path — so the run is inspectable with pi's native /resume,
   * /tree, and --fork machinery. The bespoke run store (fleet/registry)
   * keeps working unchanged; this is an additive dual-write. Omit to disable
   * the mirror entirely (other shared-runtime consumers that don't pass an
   * owning session are unaffected).
   */
  parentSession?: string;
}

export type TokenAccountingPolicy = 'provider-total' | 'uncached' | 'input-output';

export interface SpawnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cost?: number | undefined;
}

export interface SpawnTelemetry {
  usage: SpawnUsage;
  turns: number;
  toolCalls: number;
  lastActivity: number;
}

export type SpawnFailureKind = 'crashed' | 'empty' | 'schema_invalid' | 'aborted' | 'handoff_failed';

export type SpawnFailure = {
  ok: false;
  runId: string;
  kind: SpawnFailureKind;
  error: string;
  text: string;
  usage: SpawnUsage;
  durationMs: number;
};

export type SpawnResult =
  | { ok: true; runId: string; text: string; data?: unknown; usage: SpawnUsage; durationMs: number }
  | SpawnFailure;

/** One line of a bounded child transcript, for post-hoc debugging. */
export interface TranscriptEntry {
  kind: 'turn' | 'tool';
  label: string;
  toolCall?: ToolCallSnapshot | undefined;
}

/** Where a worktree-isolated run lived and what it changed. */
export interface WorktreeInfo {
  /** Worktree path (kept on disk until GC, for inspection/manual merge). */
  path: string;
  /** Main repo root the worktree belongs to, when known. */
  repoRoot?: string | undefined;
  /** Full untruncated `git diff --cached HEAD` patch file, when anything changed. */
  patchPath?: string | undefined;
  changedFiles?: number | undefined;
}

export interface RunRecord {
  runId: string;
  namespace: string;
  agent?: string | undefined;
  model?: string | undefined;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted';
  promptPreview: string;
  /** Full child program/prompt, bounded when persisted for Ctrl+O inspection. */
  program?: string | undefined;
  /** Creation/queue admission time retained for backwards compatibility. */
  startedAt: number;
  /** Explicit queue and execution timing for capacity diagnostics. */
  queuedAt?: number | undefined;
  runningAt?: number | undefined;
  queueDurationMs?: number | undefined;
  executionDurationMs?: number | undefined;
  endedAt?: number | undefined;
  usage?: SpawnUsage | undefined;
  /** Live runtime activity telemetry. Informational only; never used as a limit. */
  telemetry?: SpawnTelemetry | undefined;
  turnCount?: number | undefined;
  toolCallCount?: number | undefined;
  lastActivityAt?: number | undefined;
  /** Logical dispatch grouping; group records are synthesized by the UI layer. */
  taskGroupId?: string | undefined;
  parentTaskGroupId?: string | undefined;
  taskGroupLabel?: string | undefined;
  runKind?: 'run' | 'group' | undefined;
  error?: string | undefined;
  /** Host pi process id — reaping distinguishes ghosts from live runs. */
  hostPid?: number | undefined;
  /** Owning pi session file, used to scope operational fleet views. */
  ownerSession?: string | undefined;
  /** Relay address registered by the live child session, when relay is loaded. */
  relayAddress?: string | undefined;
  /** Last N child events (turns/tool calls), bounded. */
  transcript?: TranscriptEntry[] | undefined;
  worktree?: WorktreeInfo | undefined;
  /**
   * Path to a standard pi session JSONL mirror of this run, when dual-written
   * via `SessionManager` (see SpawnOptions.parentSession). Additive to the
   * bespoke run store — the fleet/registry still read the .json artifact.
   */
  sessionFile?: string | undefined;
}

export type RuntimeSteeringCause = 'queued' | 'running' | 'settling' | 'terminal' | 'not-found';

export type RuntimeSteeringResult =
  | { ok: true; runId: string; cause: 'running'; deliveredAt: number }
  | { ok: false; runId: string; cause: Exclude<RuntimeSteeringCause, 'running'>; message: string };

export interface SubagentRuntime {
  readonly namespace: string;
  spawn(options: SpawnOptions): Promise<SpawnResult>;
  /** Launch without awaiting; track via listRuns()/artifacts or the returned promise. */
  spawnDetached(options: SpawnOptions): { runId: string; done: Promise<SpawnResult> };
  /** Inject a steering message into an already-running child session. Never respawns or changes grants. */
  steer(runId: string, message: string): Promise<RuntimeSteeringResult>;
  /** Snapshot of recent runs, newest first. */
  listRuns(): RunRecord[];
  /** Currently executing (not queued) spawns. */
  activeCount(): number;
  /** Update the per-runtime concurrency cap; queued runs observe it immediately. */
  setMaxConcurrent(value: number): void;
}

// ── Internals ──────────────────────────────────────────────────────────────

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_RETAINED_RUNS = 200;
const MAX_ARTIFACT_OUTPUT_CHARS = 64 * 1024;
const MAX_ARTIFACT_FILES_READ = 500;
const MAX_TRANSCRIPT_ENTRIES = 20;
const MAX_RUNTIME_STEERING_MESSAGE_CHARS = 16 * 1024;
/** Persisted artifacts (and their worktrees) are GC'd after this age. */
export const ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// ── Process-wide child budget ─────────────────────────────────────────────
// Module-level on purpose: every extension gets its own copy of this module
// under pi's loader, so a TRUE cross-extension budget would need a file lock
// (overkill). What this does cover is the realistic stacking case — multiple
// runtimes created inside ONE extension instance (e.g. codemode spawning a
// workflow that spawns children) — and it caps each runtime's own acquire()
// below it anyway, so 3 runtimes x 4 = 12 cannot stack within one extension.
// Cross-extension stacking is bounded by the per-runtime limit.
const GLOBAL_MAX_CHILDREN = 8;
let globalActive = 0;
type SlotWaiter = { resolve: (acquired: boolean) => void; signal?: AbortSignal; onAbort?: () => void };
const globalWaiters: SlotWaiter[] = [];

function acquireGlobal(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (globalActive < GLOBAL_MAX_CHILDREN) {
    globalActive++;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const waiter: SlotWaiter = { resolve, signal };
    const cancel = () => {
      const index = globalWaiters.indexOf(waiter);
      if (index >= 0) globalWaiters.splice(index, 1);
      resolve(false);
    };
    waiter.onAbort = cancel;
    if (signal) signal.addEventListener('abort', cancel, { once: true });
    globalWaiters.push(waiter);
  });
}

function releaseGlobal(): void {
  globalActive = Math.max(0, globalActive - 1);
  while (globalWaiters.length > 0) {
    const next = globalWaiters.shift()!;
    if (next.signal?.aborted) {
      next.resolve(false);
      continue;
    }
    if (next.onAbort && next.signal) next.signal.removeEventListener('abort', next.onAbort);
    globalActive++;
    next.resolve(true);
    return;
  }
}

function fail(runId: string, kind: SpawnFailureKind, error: string, startedAt: number): SpawnFailure {
  return {
    ok: false,
    runId,
    kind,
    error,
    text: '',
    usage: emptyUsage(),
    durationMs: Date.now() - startedAt,
  };
}

/** Mark a run record failed from an early (pre-spawn) failure result. */
function markFailed(record: RunRecord, result: SpawnFailure): SpawnFailure {
  record.status = result.kind === 'aborted' ? 'aborted' : 'failed';
  record.endedAt = Date.now();
  if (record.runningAt !== undefined) record.executionDurationMs = record.endedAt - record.runningAt;
  else record.queueDurationMs = record.endedAt - (record.queuedAt ?? record.startedAt);
  record.error = result.error;
  record.usage = result.usage;
  return result;
}

/**
 * The child session's terminal error, if its last turn failed or was aborted.
 * Typed through AgentSession so an SDK rename breaks the build, not silently.
 */
function childSessionError(session: AgentSession): string | undefined {
  return session.agent.state.errorMessage;
}

/**
 * Additive dual-write: mirror a finished child run's messages into a standard
 * pi session JSONL via the real SessionManager, linked back to the owning
 * session through `parentSession`. Returns the new session file path, or
 * undefined when no mirror was written (no messages, or a best-effort
 * failure). Never throws — the bespoke .json artifact remains the source of
 * truth for the fleet/registry.
 *
 * `parentSession` is the owning pi session's file path
 * (ctx.sessionManager.getSessionFile() from the dispatch tool). When
 * undefined (in-memory/print host) the mirror is still written, just without
 * parent linkage. SessionManager.appendMessage refuses compactionSummary and
 * branchSummary messages, so those are filtered — a single-prompt child run
 * should never produce them, but the guard keeps a compacted child from
 * breaking the mirror.
 */
function writeSessionMirror(
  messages: readonly any[],
  cwd: string,
  parentSession: string | undefined,
): string | undefined {
  const safe = messages.filter((m) => {
    const role = m?.role;
    return (
      role === 'user' || role === 'assistant' || role === 'toolResult' || role === 'bashExecution' || role === 'custom'
    );
  });
  if (safe.length === 0) return undefined;
  try {
    const mgr = SessionManager.create(cwd, undefined, parentSession ? { parentSession } : undefined);
    for (const msg of safe) mgr.appendMessage(msg);
    // SessionManager creates the JSONL lazily — only once the first assistant
    // message is appended (see its _persist 'hasAssistant' gate). A child that
    // crashed before producing any assistant turn therefore leaves no file on
    // disk, and getSessionFile() would return a path to nothing. Only report a
    // sessionFile when the mirror was actually written.
    const file = mgr.getSessionFile();
    return file && fs.existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}
export { writeSessionMirror };

/** Extract the text of the last assistant message that produced any. */
function lastAssistantText(messages: readonly any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const text = m.content
      .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('')
      .trim();
    if (text) return text;
  }
  return '';
}

function emptyUsage(): SpawnUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function messageUsage(message: any): SpawnUsage | undefined {
  if (message?.role !== 'assistant' || !message.usage) return undefined;
  const raw = message.usage;
  const inputTokens = firstNumber(raw.inputTokens, raw.input, raw.promptTokens, raw.prompt_tokens) ?? 0;
  const outputTokens = firstNumber(raw.outputTokens, raw.output, raw.completionTokens, raw.completion_tokens) ?? 0;
  const cacheReadTokens = firstNumber(
    raw.cacheReadTokens,
    raw.cacheRead,
    raw.cachedInputTokens,
    raw.cached_input_tokens,
    raw.inputCacheReadTokens,
    raw.input_cache_read_tokens,
  ) ?? 0;
  const cacheWriteTokens = firstNumber(
    raw.cacheWriteTokens,
    raw.cacheWrite,
    raw.cacheCreationInputTokens,
    raw.cache_creation_input_tokens,
    raw.inputCacheWriteTokens,
    raw.input_cache_write_tokens,
  ) ?? 0;
  const totalTokens = firstNumber(raw.totalTokens, raw.total, raw.total_tokens) ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const usage: SpawnUsage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
  const cost = firstNumber(raw.cost?.total, raw.cost?.usd, raw.cost, raw.totalCost, raw.total_cost);
  if (cost !== undefined) usage.cost = cost;
  return usage;
}

function addMessageUsage(usage: SpawnUsage, message: any): void {
  const next = messageUsage(message);
  if (!next) return;
  usage.inputTokens += next.inputTokens;
  usage.outputTokens += next.outputTokens;
  usage.cacheReadTokens += next.cacheReadTokens;
  usage.cacheWriteTokens += next.cacheWriteTokens;
  usage.totalTokens += next.totalTokens;
  if (typeof next.cost === 'number') usage.cost = (usage.cost ?? 0) + next.cost;
}

function sumUsage(messages: readonly any[]): SpawnUsage {
  const usage = emptyUsage();
  for (const message of messages) addMessageUsage(usage, message);
  return usage;
}

function accountingTokens(usage: SpawnUsage, policy: TokenAccountingPolicy): number {
  switch (policy) {
    case 'input-output':
      return usage.inputTokens + usage.outputTokens;
    case 'uncached':
      return Math.max(0, usage.inputTokens - usage.cacheReadTokens) + usage.outputTokens + usage.cacheWriteTokens;
    case 'provider-total':
      return usage.totalTokens;
  }
}

function normalizeThresholds(value: number[] | undefined): number[] {
  const raw = value ?? [50, 75, 90];
  return [...new Set(raw
    .map((n) => (n > 1 ? n / 100 : n))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 1))].sort((a, b) => a - b);
}

function thresholdNotice(kind: 'token' | 'cost', threshold: number, used: number, budget: number): string {
  const percent = Math.round(threshold * 100);
  const unit = kind === 'token' ? 'token' : 'cost';
  const spent = kind === 'cost' ? `$${used.toFixed(4)}` : String(Math.floor(used));
  const limit = kind === 'cost' ? `$${budget}` : String(Math.floor(budget));
  return [
    `Soft budget notice: this child has used at least ${percent}% of its ${unit} budget (${spent} of ${limit}).`,
    'Assess whether your current evidence is sufficient to answer now.',
    'If sufficient, provide your final response; if not, continue only with the minimum additional work needed.',
    'Do not assume any task shape beyond your assigned objective.',
  ].join(' ');
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function firstRecord(...values: unknown[]): Record<string, unknown> | undefined {
  for (const value of values) {
    const row = objectRecord(value);
    if (row) return row;
  }
  return undefined;
}

function stringFromRecord(row: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!row) return undefined;
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function boolFromRecord(row: Record<string, unknown> | undefined, keys: string[]): boolean | undefined {
  if (!row) return undefined;
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function stringsFromUnknown(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

/**
 * Best-effort structural extraction from SDK tool events. It never infers paths
 * from natural language or shell strings; only explicit argument fields count.
 */
export function toolCallSnapshotFromEvent(event: unknown): ToolCallSnapshot {
  const row = objectRecord(event) ?? {};
  const input = firstRecord(row.input, row.args, row.arguments, row.params, row.parameters);
  const details = firstRecord(row.details, row.result, row.output);
  const name = stringFromRecord(row, ['toolName', 'name', 'tool']) ?? 'tool';
  const inspectedPaths = [
    ...stringsFromUnknown(input?.path),
    ...stringsFromUnknown(input?.paths),
    ...stringsFromUnknown(input?.file),
    ...stringsFromUnknown(input?.files),
  ];
  return {
    name,
    ...(input ? { input } : {}),
    ...(boolFromRecord(row, ['cacheHit', 'cached']) ?? boolFromRecord(details, ['cacheHit', 'cached']) ? { cacheHit: true } : {}),
    ...(inspectedPaths.length > 0 ? { inspectedPaths } : {}),
  };

}

/** Parse JSON out of a final message: fenced block, whole body, or outermost {...}/[...] slice. */
function extractJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  candidates.push(text.trim());
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // try next candidate
    }
  }
  return { ok: false };
}

function validateOutput(schema: TSchema, raw: unknown): { ok: true; data: unknown } | { ok: false; error: string } {
  if (Value.Check(schema, raw)) return { ok: true, data: raw };
  // One normalization pass: drop unknown properties, coerce convertible
  // scalars, then re-check. Keeps 'additionalProperties: false' schemas
  // tolerant of chatty models without engine-side string surgery.
  try {
    const normalized = Value.Convert(schema, Value.Clean(schema, structuredClone(raw)));
    if (Value.Check(schema, normalized)) return { ok: true, data: normalized };
  } catch {
    // fall through to error reporting
  }
  const errors = [...Value.Errors(schema, raw)]
    .slice(0, 3)
    .map((e) => `${e.instancePath || '/'}: ${e.message}`)
    .join('; ');
  return { ok: false, error: errors || 'output did not match schema' };
}

/**
 * Resolve a bare resource name under the agent dir to a contained absolute
 * path, or null if the name could escape. Untrusted config (e.g. project-local
 * config files) must never smuggle path separators or '..' into a path handed
 * to a child's loader.
 */
export function resolveContainedAgentResource(
  kind: 'extensions' | 'skills',
  name: string,
  leaf: string,
): string | null {
  if (kind !== 'extensions' && kind !== 'skills') return null;
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) return null;
  if (name.includes('/') || name.includes('\\') || name === '..' || name === '.') return null;
  const baseDir = path.join(getAgentDir(), kind);
  const resolved = path.resolve(baseDir, name, leaf);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep)) return null;
  return resolved;
}

/** A RunRecord persisted to disk, optionally carrying the run's output text. */
export interface RunArtifact extends RunRecord {
  output?: string | undefined;
}

/**
 * Read persisted run artifacts from a shared root ("<root>/<namespace>/<runId>.json").
 * Cross-extension by design: every runtime persisting to the same root is
 * visible here, which is what a fleet view needs given pi's per-extension
 * module isolation. Defensive against partial/garbage files.
 */
export function readRunArtifacts(rootDir: string): RunArtifact[] {
  const out: RunArtifact[] = [];
  let namespaces: fs.Dirent[];
  try {
    namespaces = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  let read = 0;
  for (const ns of namespaces) {
    if (!ns.isDirectory()) continue;
    const dir = path.join(rootDir, ns.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      read++;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, file.name), 'utf8'));
        if (
          parsed &&
          typeof parsed.runId === 'string' &&
          typeof parsed.status === 'string' &&
          typeof parsed.promptPreview === 'string'
        ) {
          out.push(parsed as RunArtifact);
        }
      } catch {
        // skip unreadable artifact
      }
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_ARTIFACT_FILES_READ);
}

/**
 * One GC + reaping pass over persisted run artifacts:
 * - records older than ARTIFACT_RETENTION_MS are deleted, together with their
 *   sibling `<runId>.patch` and any recorded worktree;
 * - records still 'queued'/'running' whose hostPid is not this process are
 *   ghosts of a dead host (in-process children cannot outlive it) — marked
 *   'aborted' with an explanatory error so /fleet shows the truth.
 *
 * Returns counts for observability. Never throws. Injectable `now` for tests.
 */
export function sweepRunArtifacts(
  rootDir: string,
  opts: { now?: number; retentionMs?: number } = {},
): { deleted: number; reaped: number } {
  const now = opts.now ?? Date.now();
  const retentionMs = opts.retentionMs ?? ARTIFACT_RETENTION_MS;
  let deleted = 0;
  let reaped = 0;
  let namespaces: fs.Dirent[];
  try {
    namespaces = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return { deleted, reaped };
  }
  for (const ns of namespaces) {
    if (!ns.isDirectory()) continue;
    const dir = path.join(rootDir, ns.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const filePath = path.join(dir, file.name);
      let record: RunArtifact;
      try {
        record = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RunArtifact;
      } catch {
        continue; // unreadable — left for retention GC by mtime another day
      }
      if (!record || typeof record.runId !== 'string') continue;

      const isGhost =
        (record.status === 'running' || record.status === 'queued') &&
        typeof record.hostPid === 'number' &&
        record.hostPid !== process.pid &&
        !isPidLive(record.hostPid);
      if (isGhost) {
        try {
          // A ghost run's host died before runChild could clean up — remove
          // its worktree now so a hard exit (SIGKILL/crash) can't leak one.
          // .patch siblings are reaped by the age-based GC below when their
          // artifact ages out; an aborted run captures no patch, so there is
          // usually nothing to reap here.
          if (record.worktree?.path) removeWorktree(record.worktree.repoRoot ?? null, record.worktree.path);
          record.status = 'aborted';
          record.endedAt = now;
          record.error =
            'Host pi process exited while this run was active (in-process children cannot outlive their host).';
          if (record.worktree?.path) record.worktree = undefined;
          fs.writeFileSync(filePath, JSON.stringify(record, null, 2));
          reaped++;
        } catch {
          // best-effort
        }
        continue;
      }

      const age = now - (record.endedAt ?? record.startedAt ?? 0);
      if (age <= retentionMs) continue;
      try {
        if (record.worktree?.path) removeWorktree(record.worktree.repoRoot ?? null, record.worktree.path);
        fs.rmSync(filePath, { force: true });
        fs.rmSync(filePath.replace(/\.json$/, '.patch'), { force: true });
        deleted++;
      } catch {
        // best-effort
      }
    }
  }
  return { deleted, reaped };
}

function isPidLive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is not signalable by this user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let sweptThisProcess = false;
/** Run sweepRunArtifacts once per host process (each extension loads its own copy; cheap and idempotent). */
export function sweepRunArtifactsOnce(rootDir: string): void {
  if (sweptThisProcess) return;
  sweptThisProcess = true;
  try {
    sweepRunArtifacts(rootDir);
  } catch {
    // never block startup on GC
  }
}

// ── Runtime ────────────────────────────────────────────────────────────────

type ToolResult = { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> };
type RuntimeStage = 'queued' | 'running' | 'settling' | 'terminal';
type PendingRuntimeSteering = {
  message: string;
  resolve: (result: RuntimeSteeringResult) => void;
};
type RuntimeControl = {
  runId: string;
  stage: RuntimeStage;
  enqueue?: ((pending: PendingRuntimeSteering) => boolean) | undefined;
};

function cloneToolResult<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function cachedToolExecute<P extends Record<string, unknown>>(
  toolName: string,
  cache: Map<string, ToolResult>,
  execute: (params: P) => Promise<ToolResult> | ToolResult,
  observe?: (tool: string, params: P, cacheHit: boolean) => void,
): (id: string, params: P) => Promise<ToolResult> {
  return async (_id, params) => {
    const key = `${toolName}:${stableJson(params)}`;
    const cached = cache.get(key);
    if (cached) {
      observe?.(toolName, params, true);
      const hit = cloneToolResult(cached);
      hit.details = { ...(hit.details ?? {}), cacheHit: true };
      return hit;
    }
    observe?.(toolName, params, false);
    const result = await execute(params);
    const stored = cloneToolResult(result);
    stored.details = { ...(stored.details ?? {}), cacheHit: false };
    cache.set(key, stored);
    return cloneToolResult(stored);
  };
}

function resolveMaybeRelative(cwd: string, value: string): string {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(cwd, value);
}

function isRealContained(root: string, target: string): boolean {
  const realRoot = fs.realpathSync.native(root);
  const realTarget = fs.realpathSync.native(target);
  const relative = path.relative(realRoot, realTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function boundaryRoots(cwd: string, allowedPaths: string[] | undefined, specificRoots: string[] | undefined): string[] | undefined {
  if (allowedPaths === undefined && specificRoots === undefined) return undefined;
  return [...(allowedPaths ?? []), ...(specificRoots ?? [])].map((entry) => resolveMaybeRelative(cwd, entry));
}

function checkBoundary(cwd: string, roots: string[] | undefined, target: string): { ok: true; resolved: string } | { ok: false; message: string } {
  const resolved = resolveMaybeRelative(cwd, target);
  if (roots === undefined) return { ok: true, resolved };
  for (const root of roots) {
    try {
      if (isRealContained(root, resolved)) return { ok: true, resolved };
    } catch {
      // Ignore roots/targets that cannot be resolved; a later matching root may
      // still authorize the path. Read/search only operate on existing paths.
    }
  }
  return { ok: false, message: 'Path is outside the granted roots.' };
}

export function createSubagentRuntime(options: {
  namespace: string;
  maxConcurrent?: number;
  /** When set, run records (plus bounded output) persist to "<dir>/<namespace>/<runId>.json". */
  artifactsDir?: string;
}): SubagentRuntime {
  const namespace = options.namespace;
  let maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
  const artifactsDir = options.artifactsDir;
  const toolNamespace = namespace.replace(/[^a-zA-Z0-9]/g, '_');

  const runs: RunRecord[] = [];
  const controls = new Map<string, RuntimeControl>();
  let active = 0;
  const waiters: SlotWaiter[] = [];
  let modelRuntimePromise: Promise<ModelRuntime> | undefined;

  function modelRuntime(): Promise<ModelRuntime> {
    modelRuntimePromise ??= ModelRuntime.create();
    return modelRuntimePromise;
  }

  function acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: SlotWaiter = { resolve, signal };
      const cancel = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        resolve(false);
      };
      waiter.onAbort = cancel;
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      waiters.push(waiter);
    });
  }

  function release(): void {
    active = Math.max(0, active - 1);
    while (waiters.length > 0 && active < maxConcurrent) {
      const next = waiters.shift()!;
      if (next.signal?.aborted) {
        next.resolve(false);
        continue;
      }
      if (next.onAbort && next.signal) next.signal.removeEventListener('abort', next.onAbort);
      active++;
      next.resolve(true);
      return;
    }
  }

  function persist(record: RunRecord, output?: string): void {
    if (!artifactsDir) return;
    try {
      const dir = path.join(artifactsDir, namespace);
      fs.mkdirSync(dir, { recursive: true });
      const artifact: RunArtifact = { ...record };
      if (output !== undefined) artifact.output = output.slice(0, MAX_ARTIFACT_OUTPUT_CHARS);
      const file = path.join(dir, `${record.runId}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(artifact, null, 2));
      fs.renameSync(tmp, file);
    } catch {
      // artifact persistence is best-effort; never fail a run over it
    }
  }

  function recordRun(record: RunRecord): void {
    runs.unshift(record);
    if (runs.length > MAX_RETAINED_RUNS) runs.length = MAX_RETAINED_RUNS;
    persist(record);
  }

  function spawn(opts: SpawnOptions): Promise<SpawnResult> {
    return spawnDetached(opts).done;
  }

  function terminalStatus(status: RunRecord['status']): boolean {
    return status === 'completed' || status === 'failed' || status === 'aborted';
  }

  function notDelivered(runId: string, cause: Exclude<RuntimeSteeringCause, 'running'>, message: string): RuntimeSteeringResult {
    return { ok: false, runId, cause, message };
  }

  function steer(runId: string, message: string): Promise<RuntimeSteeringResult> {
    const safeMessage = sanitizeTerminalString(message, { maxChars: MAX_RUNTIME_STEERING_MESSAGE_CHARS, trim: true });
    if (!safeMessage) return Promise.resolve(notDelivered(runId, 'settling', 'Steering message is empty.'));
    const control = controls.get(runId);
    if (!control) {
      const record = runs.find((candidate) => candidate.runId === runId);
      return Promise.resolve(
        record && terminalStatus(record.status)
          ? notDelivered(runId, 'terminal', 'Child run is already terminal.')
          : notDelivered(runId, 'not-found', 'Child run was not found in this runtime.'),
      );
    }
    if (control.stage === 'queued') return Promise.resolve(notDelivered(runId, 'queued', 'Child run is still queued.'));
    if (control.stage === 'settling') return Promise.resolve(notDelivered(runId, 'settling', 'Child run is settling and no longer accepts steering.'));
    if (control.stage === 'terminal') return Promise.resolve(notDelivered(runId, 'terminal', 'Child run is already terminal.'));
    return new Promise<RuntimeSteeringResult>((resolve) => {
      const accepted = control.enqueue?.({ message: safeMessage, resolve }) ?? false;
      if (!accepted) resolve(notDelivered(runId, 'settling', 'Child run is no longer accepting steering.'));
    });
  }

  function spawnDetached(opts: SpawnOptions): { runId: string; done: Promise<SpawnResult> } {
    const runId = randomUUID();
    const startedAt = Date.now();
    // Keep the public promise non-rejecting even for malformed foreign input
    // that fails before a run record can be initialized.
    const done = spawnChild(runId, opts).catch((err): SpawnResult => ({
      ...fail(runId, 'crashed', err instanceof Error ? err.message : String(err), startedAt),
    }));
    return { runId, done };
  }

  async function spawnChild(runId: string, opts: SpawnOptions): Promise<SpawnResult> {
    const startedAt = Date.now();
    const record: RunRecord = {
      runId,
      namespace,
      status: 'queued',
      promptPreview: opts.prompt.replace(/\s+/g, ' ').trim().slice(0, 80),
      program: opts.prompt.slice(0, 16 * 1024),
      startedAt,
      queuedAt: startedAt,
      // Persist the host before waiting for a slot. A host that dies while a
      // run is queued must be distinguishable from an old pre-hardening record.
      hostPid: process.pid,
    };
    if (opts.agent) record.agent = opts.agent;
    if (opts.model) record.model = opts.model;
    const ownerSession = opts.ownerSession ?? opts.parentSession;
    if (ownerSession) record.ownerSession = ownerSession;
    if (opts.taskGroupId) record.taskGroupId = opts.taskGroupId;
    if (opts.parentTaskGroupId) record.parentTaskGroupId = opts.parentTaskGroupId;
    if (opts.taskGroupLabel) record.taskGroupLabel = opts.taskGroupLabel;
    recordRun(record);
    const control: RuntimeControl = { runId, stage: 'queued' };
    controls.set(runId, control);

    const finishEarly = (result: SpawnFailure): SpawnFailure => {
      markFailed(record, result);
      persist(record, result.text);
      return result;
    };

    // Ecosystem recursion guard — honored, not namespaced. See header.
    if (process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_CHILD) {
      return finishEarly(
        fail(
          runId,
          'crashed',
          'Refusing to spawn: PI_SUBAGENT_DEPTH/PI_SUBAGENT_CHILD present (nested orchestration is an ecosystem-level guard).',
          startedAt,
        ),
      );
    }

    if (
      opts.thinkingLevel !== undefined &&
      !THINKING_LEVELS.includes(opts.thinkingLevel as (typeof THINKING_LEVELS)[number])
    ) {
      return finishEarly(
        fail(
          runId,
          'crashed',
          `Invalid thinkingLevel ${JSON.stringify(opts.thinkingLevel)}; expected one of ${THINKING_LEVELS.join(', ')}.`,
          startedAt,
        ),
      );
    }
    if (
      opts.tokenAccounting !== undefined &&
      !TOKEN_ACCOUNTING_POLICIES.includes(opts.tokenAccounting as (typeof TOKEN_ACCOUNTING_POLICIES)[number])
    ) {
      return finishEarly(
        fail(
          runId,
          'crashed',
          `Invalid tokenAccounting ${JSON.stringify(opts.tokenAccounting)}; expected one of ${TOKEN_ACCOUNTING_POLICIES.join(', ')}.`,
          startedAt,
        ),
      );
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let admissionAbortReason: string | undefined;
    const admissionAbort = new AbortController();
    const abortAdmission = (reason: string) => {
      if (admissionAbortReason !== undefined) return;
      admissionAbortReason = reason;
      admissionAbort.abort();
    };
    const onSignalAbort = () => abortAdmission('Aborted by caller');
    if (opts.signal) {
      if (opts.signal.aborted) onSignalAbort();
      else opts.signal.addEventListener('abort', onSignalAbort, { once: true });
    }
    const admissionTimer =
      timeoutMs > 0
        ? setTimeout(() => abortAdmission(`Timed out after ${timeoutMs}ms`), timeoutMs)
        : undefined;

    let acquired = false;
    let globalAcquired = false;
    try {
      acquired = await acquire(admissionAbort.signal);
      if (!acquired) {
        return finishEarly(fail(runId, 'aborted', admissionAbortReason ?? 'Aborted while waiting for a spawn slot', startedAt));
      }
      globalAcquired = await acquireGlobal(admissionAbort.signal);
      if (!globalAcquired) {
        return finishEarly(fail(runId, 'aborted', admissionAbortReason ?? 'Aborted while waiting for the global spawn slot', startedAt));
      }
      record.status = 'running';
      control.stage = 'running';
      record.runningAt = Date.now();
      record.queueDurationMs = record.runningAt - (record.queuedAt ?? record.startedAt);
      // Keep this assignment even though it is set at queue time: it documents
      // the live ownership boundary in the persisted artifact.
      record.hostPid = process.pid;
      persist(record);
      return await runChild(runId, opts, startedAt, record, control, {
        signal: admissionAbort.signal,
        getReason: () => admissionAbortReason,
      });
    } catch (err) {
      // runChild is deliberately defensive, but this outer boundary is the
      // final no-rejection guarantee. Also clean a worktree created before an
      // SDK/loader failure could be converted into a typed result.
      if (record.worktree?.path) {
        removeWorktree(record.worktree.repoRoot ?? null, record.worktree.path);
        record.worktree = undefined;
      }
      return finishEarly(
        fail(runId, 'crashed', err instanceof Error ? err.message : String(err), startedAt),
      );
    } finally {
      if (admissionTimer) clearTimeout(admissionTimer);
      opts.signal?.removeEventListener('abort', onSignalAbort);
      control.stage = 'terminal';
      controls.delete(runId);
      if (globalAcquired) releaseGlobal();
      if (acquired) release();
    }
  }

  async function runChild(
    runId: string,
    opts: SpawnOptions,
    startedAt: number,
    record: RunRecord,
    control: RuntimeControl,
    admission: { signal: AbortSignal; getReason: () => string | undefined },
  ): Promise<SpawnResult> {
    const finishEarly = (result: SpawnFailure): SpawnFailure => {
      if (record.worktree?.path) {
        removeWorktree(record.worktree.repoRoot ?? null, record.worktree.path);
        record.worktree = undefined;
      }
      markFailed(record, result);
      persist(record, result.text);
      return result;
    };
    let cwd = path.resolve(opts.cwd ?? process.cwd());
    const checkAdmissionAbort = (): SpawnFailure | undefined => {
      const reason = admission.getReason();
      return reason ? fail(runId, 'aborted', reason, startedAt) : undefined;
    };

    // Worktree isolation: the child writes into a detached worktree, never
    // the caller's tree. Handoff (full patch incl. untracked files) is
    // captured at settle; merge-back is the caller's decision.
    if (opts.worktree) {
      const repoRoot = findRepoRoot(cwd);
      if (!repoRoot) {
        return finishEarly(
          fail(runId, 'crashed', `worktree requested but ${cwd} is not inside a git repository`, startedAt),
        );
      }
      const added = addWorktree(repoRoot, runId);
      if ('error' in added) {
        return finishEarly(fail(runId, 'crashed', `worktree setup failed: ${added.error}`, startedAt));
      }
      record.worktree = { path: added.path, repoRoot };
      // Preserve a nested caller cwd inside the isolated worktree. Starting
      // every child at the worktree root breaks tools that expect project
      // configuration relative to a subdirectory.
      let relativeCwd: string;
      try {
        relativeCwd = path.relative(fs.realpathSync.native(repoRoot), fs.realpathSync.native(cwd));
      } catch {
        relativeCwd = path.relative(repoRoot, cwd);
      }
      if (path.isAbsolute(relativeCwd) || relativeCwd === '..' || relativeCwd.startsWith(`..${path.sep}`)) {
        removeWorktree(repoRoot, added.path);
        record.worktree = undefined;
        return finishEarly(fail(runId, 'crashed', `worktree cwd escaped repository root: ${cwd}`, startedAt));
      }
      cwd = relativeCwd && relativeCwd !== '.' ? path.join(added.path, relativeCwd) : added.path;
    }

    // Supervisor channel: a closure tool, not a protocol.
    const customTools = [];
    const toolCache = new Map<string, ToolResult>();
    const transcript: TranscriptEntry[] = [];
    const observeCachedTool = (tool: string, params: Record<string, unknown>, cacheHit: boolean) => {
      for (let index = transcript.length - 1; index >= 0; index--) {
        const entry = transcript[index];
        if (entry?.kind !== 'tool' || entry.label !== tool) continue;
        entry.toolCall = { name: tool, input: params, cacheHit, inspectedPaths: stringsFromUnknown(params.path) };
        return;
      }
    };
    const readBoundaryRoots = boundaryRoots(cwd, opts.allowedPaths, opts.readRoots);
    const searchBoundaryRoots = boundaryRoots(cwd, opts.allowedPaths, opts.searchRoots);
    {
      customTools.push(
        defineTool({
          name: 'read',
          label: 'Read File',
          description: 'Read a text file. This delegated runtime enforces granted read roots with realpath containment.',
          parameters: Type.Object({
            path: Type.String(),
            offset: Type.Optional(Type.Number()),
            limit: Type.Optional(Type.Number()),
          }),
          execute: cachedToolExecute('read', toolCache, async (params: { path: string; offset?: number; limit?: number }) => {
            const bounded = checkBoundary(cwd, readBoundaryRoots, params.path);
            if (!bounded.ok) return { content: [{ type: 'text' as const, text: bounded.message }], details: { denied: true } };
            let text: string;
            try {
              const stat = fs.statSync(bounded.resolved);
              if (!stat.isFile()) return { content: [{ type: 'text' as const, text: 'Path is not a file.' }], details: { denied: true } };
              text = fs.readFileSync(bounded.resolved, 'utf8');
            } catch (error) {
              return { content: [{ type: 'text' as const, text: `Read failed: ${error instanceof Error ? error.message : String(error)}` }], details: { exitCode: null } };
            }
            const lines = text.split('\n');
            const offset = Math.max(1, Math.floor(params.offset ?? 1));
            const limit = Math.max(1, Math.floor(params.limit ?? 2000));
            return { content: [{ type: 'text' as const, text: lines.slice(offset - 1, offset - 1 + limit).join('\n') }], details: { path: bounded.resolved } };
          }, observeCachedTool),
        }),
      );
    }
    let safeSearchToolName: string | undefined;
    if (opts.safeSearch) {
      safeSearchToolName = `${toolNamespace}_search`;
      customTools.push(
        defineTool({
          name: safeSearchToolName,
          label: 'Search Files',
          description: 'Read-only ripgrep search in the child working directory. Arguments are passed directly without a shell.',
          parameters: Type.Object({
            query: Type.String(),
            path: Type.Optional(Type.String({ description: 'Relative path under the working directory; default .' })),
            glob: Type.Optional(Type.String({ description: 'Optional ripgrep glob' })),
            maxResults: Type.Optional(Type.Number({ description: 'Maximum output lines, default 200, max 1000' })),
          }),
          execute: cachedToolExecute(safeSearchToolName, toolCache, async (params: { query: string; path?: string; glob?: string; maxResults?: number }) => {
            const target = params.path ?? '.';
            const bounded = checkBoundary(cwd, searchBoundaryRoots, target);
            if (!bounded.ok) {
              return { content: [{ type: 'text' as const, text: 'Search path escapes the granted roots.' }], details: { exitCode: null, denied: true } };
            }
            const max = Math.min(1000, Math.max(1, Math.floor(params.maxResults ?? 200)));
            const args = ['--line-number', '--no-heading', '--color', 'never', '--max-count', String(max)];
            if (params.glob) args.push('--glob', params.glob);
            args.push('--', params.query, bounded.resolved);
            const searched = spawnSync('rg', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
            const output = `${searched.stdout ?? ''}${searched.stderr ?? ''}`.split('\n').slice(0, max).join('\n');
            return { content: [{ type: 'text' as const, text: output || '(no matches)' }], details: { exitCode: searched.status } };
          }, observeCachedTool),
        }),
      );
    }
    let supervisorToolName: string | undefined;
    if (opts.onSupervisorRequest) {
      const handler = opts.onSupervisorRequest;
      supervisorToolName = `${toolNamespace}_contact_supervisor`;
      customTools.push(
        defineTool({
          name: supervisorToolName,
          label: 'Contact Supervisor',
          description:
            'Contact the parent/supervisor session for a decision, clarification, or progress update. The reply arrives as the tool result.',
          parameters: Type.Object({
            message: Type.String({ description: 'What you need from the supervisor' }),
            reason: Type.Optional(Type.String({ description: 'e.g. need_decision, progress_update' })),
          }),
          execute: async (_id, params) => {
            const request: SupervisorRequest = { message: params.message };
            if (params.reason !== undefined) request.reason = params.reason;
            const reply = await handler(request);
            return { content: [{ type: 'text' as const, text: String(reply) }], details: {} };
          },
        }),
      );
    }

    // Tool allowlist: undefined → pi defaults; array → exactly those (+ supervisor tool).
    let tools: string[] | undefined;
    if (opts.tools !== undefined) {
      tools = [...opts.tools];
      if (safeSearchToolName && !tools.includes(safeSearchToolName)) tools.push(safeSearchToolName);
      if (supervisorToolName && !tools.includes(supervisorToolName)) tools.push(supervisorToolName);
    }

    const preRuntimeAbort = checkAdmissionAbort();
    if (preRuntimeAbort) return finishEarly(preRuntimeAbort);
    const runtime = await modelRuntime();
    const postRuntimeAbort = checkAdmissionAbort();
    if (postRuntimeAbort) return finishEarly(postRuntimeAbort);

    let model: ReturnType<typeof resolveCliModel>['model'];
    let thinkingLevel = opts.thinkingLevel;
    if (opts.model !== undefined) {
      const resolved = resolveCliModel({ cliModel: opts.model, modelRuntime: runtime });
      if (resolved.error || !resolved.model) {
        return finishEarly(fail(runId, 'crashed', resolved.error ?? `Unknown model: ${opts.model}`, startedAt));
      }
      model = resolved.model;
      thinkingLevel ??= resolved.thinkingLevel;
    }

    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: getAgentDir(),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: !opts.includeContextFiles,
      additionalExtensionPaths: opts.extensionPaths ?? [],
      additionalSkillPaths: opts.skillPaths ?? [],
      ...(opts.systemPrompt !== undefined
        ? opts.replaceSystemPrompt
          ? { systemPrompt: opts.systemPrompt }
          : { appendSystemPrompt: [opts.systemPrompt] }
        : {}),
    });
    await loader.reload();
    const postLoaderAbort = checkAdmissionAbort();
    if (postLoaderAbort) return finishEarly(postLoaderAbort);

    const childSessionManager = SessionManager.inMemory(cwd);
    record.relayAddress = opts.relayEnabled
      ? createHash('sha256').update(`${cwd}${childSessionManager.getSessionId()}`).digest('hex').slice(0, 12)
      : undefined;
    persist(record);

    const preSessionAbort = checkAdmissionAbort();
    if (preSessionAbort) return finishEarly(preSessionAbort);
    const { session } = await createAgentSession({
      cwd,
      agentDir: getAgentDir(),
      modelRuntime: runtime,
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as never } : {}),
      ...(tools !== undefined ? { tools } : {}),
      customTools,
      resourceLoader: loader,
      sessionManager: childSessionManager,
      settingsManager: SettingsManager.inMemory(),
    });

    const postSessionAbort = checkAdmissionAbort();
    if (postSessionAbort) {
      try { await session.abort(); } catch { /* typed abort result remains authoritative */ }
      try { session.dispose(); } catch { /* best-effort cleanup */ }
      return finishEarly(postSessionAbort);
    }

    const steeringQueue: PendingRuntimeSteering[] = [];
    const failPendingSteering = (cause: Exclude<RuntimeSteeringCause, 'running'>, message: string) => {
      while (steeringQueue.length > 0) steeringQueue.shift()!.resolve(notDelivered(runId, cause, message));
    };
    control.enqueue = (pending) => {
      if (control.stage !== 'running') return false;
      steeringQueue.push(pending);
      return true;
    };

    let abortReason: string | undefined;
    const abortOnce = (reason: string) => {
      if (abortReason !== undefined) return;
      abortReason = reason;
      try {
        const pending = session.abort();
        if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
          void (pending as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // An abort failure is still represented by the typed aborted result.
      }
    };
    const onAdmissionAbort = () => abortOnce(admission.getReason() ?? 'Aborted');
    if (admission.signal.aborted) onAdmissionAbort();
    else admission.signal.addEventListener('abort', onAdmissionAbort, { once: true });

    let turnCount = 0;
    let toolCallCount = 0;
    let lastActivity = Date.now();
    const liveUsage = emptyUsage();
    const tokenAccounting = opts.tokenAccounting ?? 'provider-total';
    const budgetThresholds = normalizeThresholds(opts.budgetThresholds);
    const notifiedTokenThresholds = new Set<number>();
    const notifiedCostThresholds = new Set<number>();
    const notificationQueue: string[] = [];
    const telemetry = (): SpawnTelemetry => ({ usage: { ...liveUsage }, turns: turnCount, toolCalls: toolCallCount, lastActivity });
    const emitTelemetry = () => {
      record.telemetry = telemetry();
      try {
        opts.onTelemetry?.(record.telemetry);
      } catch {
        // Telemetry observers must never fail the child run.
      }
    };
    const enqueueThresholdNotices = () => {
      if (opts.maxTokens !== undefined) {
        const used = accountingTokens(liveUsage, tokenAccounting);
        for (const threshold of budgetThresholds) {
          if (!notifiedTokenThresholds.has(threshold) && used >= opts.maxTokens * threshold) {
            notifiedTokenThresholds.add(threshold);
            notificationQueue.push(thresholdNotice('token', threshold, used, opts.maxTokens));
          }
        }
      }
      if (opts.maxCostUsd !== undefined && typeof liveUsage.cost === 'number') {
        for (const threshold of budgetThresholds) {
          if (!notifiedCostThresholds.has(threshold) && liveUsage.cost >= opts.maxCostUsd * threshold) {
            notifiedCostThresholds.add(threshold);
            notificationQueue.push(thresholdNotice('cost', threshold, liveUsage.cost, opts.maxCostUsd));
          }
        }
      }
    };
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      // Typed narrowing: a pi event rename fails the build here instead of
      // silently disabling budget enforcement.
      lastActivity = Date.now();
      switch (event.type) {
        case 'turn_start': {
          turnCount++;
          record.turnCount = turnCount;
          record.lastActivityAt = Date.now();
          transcript.push({ kind: 'turn', label: `turn ${turnCount}` });
          break;
        }
        case 'tool_execution_start': {
          toolCallCount++;
          const toolCall = toolCallSnapshotFromEvent(event);
          record.toolCallCount = (record.toolCallCount ?? 0) + 1;
          record.lastActivityAt = Date.now();
          transcript.push({ kind: 'tool', label: toolCall.name, toolCall });
          break;
        }
        case 'message_end': {
          record.lastActivityAt = Date.now();
          addMessageUsage(liveUsage, event.message);
          enqueueThresholdNotices();
          if (opts.maxTokens !== undefined && accountingTokens(liveUsage, tokenAccounting) > opts.maxTokens) {
            abortOnce(`Token budget exceeded (${opts.maxTokens})`);
          }
          if (opts.maxCostUsd !== undefined && (liveUsage.cost ?? 0) > opts.maxCostUsd) {
            abortOnce(`Cost budget exceeded ($${opts.maxCostUsd})`);
          }
          if (event.message.role === 'assistant') {
            record.usage = { ...liveUsage };
            emitTelemetry();
            persist(record);
            try {
              opts.onUsage?.({ ...liveUsage });
            } catch {
              // Progress observers must never fail the child run.
            }
          }
          break;
        }
      }
      if (transcript.length > MAX_TRANSCRIPT_ENTRIES) transcript.splice(0, transcript.length - MAX_TRANSCRIPT_ENTRIES);
      // Mirror onto the record so /fleet can show live activity mid-run
      // (transcript/usage otherwise only exist after settle).
      record.transcript = [...transcript];
      emitTelemetry();
    });

    let promptError: unknown;
    let activeSteering: PendingRuntimeSteering | undefined;
    const promptSteering = async (pending: PendingRuntimeSteering) => {
      activeSteering = pending;
      await session.prompt(pending.message);
      activeSteering = undefined;
      if (abortReason === undefined) pending.resolve({ ok: true, runId, cause: 'running', deliveredAt: Date.now() });
      else pending.resolve(notDelivered(runId, 'settling', abortReason));
    };
    try {
      if (abortReason === undefined) await session.prompt(opts.prompt);
      while (abortReason === undefined) {
        const notice = notificationQueue.shift();
        if (notice !== undefined) {
          await session.prompt(notice);
          continue;
        }
        const steering = steeringQueue.shift();
        if (steering !== undefined) {
          await promptSteering(steering);
          continue;
        }
        break;
      }
    } catch (err) {
      promptError = err;
      activeSteering?.resolve(notDelivered(runId, 'settling', err instanceof Error ? err.message : String(err)));
      activeSteering = undefined;
    } finally {
      control.stage = 'settling';
      control.enqueue = undefined;
      failPendingSteering('settling', abortReason ?? 'Child run is settling and no longer accepts steering.');
      admission.signal.removeEventListener('abort', onAdmissionAbort);
    }

    const messages = session.messages as readonly any[];
    const text = lastAssistantText(messages);
    const usage = sumUsage(messages);
    const stateError = childSessionError(session);
    unsubscribe();
    session.dispose();
    // Worktree handoff/cleanup policy:
    // - A run that did NOT abort (completed/failed/empty/schema_invalid)
    //   captures its full patch (incl. untracked files) beside the artifact;
    //   the worktree itself is kept on disk for the 7-day inspection window
    //   and removed by sweepRunArtifacts alongside the aged-out artifact.
    // - An aborted run (signal/cancel/host-shutdown) never captures a patch:
    //   the child did not complete, so its partial tree is not a reliable
    //   handoff. Its worktree is removed immediately so an interrupt or
    //   parent exit can never leak a detached worktree. The worktree path is
    //   dropped from the record so /fleet never advertises a path that no
    //   longer exists.
    let handoffError: string | undefined;
    if (record.worktree) {
      const salvageableAbort = abortReason !== undefined && /^(Token budget|Cost budget|Timed out)/.test(abortReason);
      if (abortReason !== undefined && !salvageableAbort) {
        removeWorktree(record.worktree.repoRoot ?? null, record.worktree.path);
        record.worktree = undefined;
      } else if (artifactsDir) {
        try {
          const dir = path.join(artifactsDir, namespace);
          fs.mkdirSync(dir, { recursive: true });
          const handoff = captureHandoff(record.worktree.path, path.join(dir, `${runId}.patch`));
          if (handoff.patchPath) record.worktree.patchPath = handoff.patchPath;
          record.worktree.changedFiles = handoff.changedFiles;
          if (handoff.error) handoffError = handoff.error;
        } catch (error) {
          handoffError = `handoff capture crashed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
    }

    const endedAt = Date.now();
    const durationMs = endedAt - startedAt;
    record.endedAt = endedAt;
    if (record.runningAt !== undefined) record.executionDurationMs = endedAt - record.runningAt;
    else record.queueDurationMs = endedAt - (record.queuedAt ?? startedAt);
    record.usage = usage;
    record.telemetry = { usage: { ...usage }, turns: turnCount, toolCalls: toolCallCount, lastActivity };
    record.turnCount = turnCount;
    record.toolCallCount ??= 0;
    record.lastActivityAt ??= endedAt;
    if (transcript.length > 0) record.transcript = [...transcript];

    // Additive dual-write: mirror the run into a standard pi session JSONL via
    // the real SessionManager, with parentSession linked to the owning session.
    // This is independent of the bespoke .json artifact above (which the
    // fleet/registry still read); failures here must never fail the run.
    // Opt-in via SpawnOptions.parentSession so other shared-runtime consumers
    // (codemode/workflow) that don't pass an owning session are unaffected.
    record.sessionFile =
      opts.parentSession !== undefined ? writeSessionMirror(messages, cwd, opts.parentSession) : undefined;

    const finish = (result: SpawnResult): SpawnResult => {
      if (result.ok) {
        record.status = 'completed';
      } else {
        record.status = result.kind === 'aborted' ? 'aborted' : 'failed';
        record.error = result.error;
      }
      persist(record, result.text);
      return result;
    };

    if (handoffError !== undefined) {
      return finish({
        ok: false,
        runId,
        kind: 'handoff_failed',
        error: `${abortReason ? `${abortReason}; ` : ''}${handoffError}`,
        text,
        usage,
        durationMs,
      });
    }
    if (abortReason !== undefined) {
      return finish({
        ok: false,
        runId,
        kind: 'aborted',
        error: abortReason,
        text,
        usage,
        durationMs,
      });
    }
    if (promptError) {
      return finish({
        ok: false,
        runId,
        kind: 'crashed',
        error: promptError instanceof Error ? promptError.message : String(promptError),
        text,
        usage,
        durationMs,
      });
    }
    if (!text) {
      return finish({
        ok: false,
        runId,
        kind: 'empty',
        error: stateError ? `Child produced no output (session error: ${stateError})` : 'Child produced no output',
        text: '',
        usage,
        durationMs,
      });
    }
    if (opts.outputSchema) {
      const parsed = extractJson(text);
      if (!parsed.ok) {
        return finish({
          ok: false,
          runId,
          kind: 'schema_invalid',
          error: 'Final message did not contain parseable JSON',
          text,
          usage,
          durationMs,
        });
      }
      const validated = validateOutput(opts.outputSchema, parsed.value);
      if (!validated.ok) {
        return finish({ ok: false, runId, kind: 'schema_invalid', error: validated.error, text, usage, durationMs });
      }
      return finish({ ok: true, runId, text, data: validated.data, usage, durationMs });
    }
    return finish({ ok: true, runId, text, usage, durationMs });
  }

  return {
    namespace,
    spawn,
    spawnDetached,
    steer,
    listRuns: () => runs.map((r) => ({ ...r })),
    activeCount: () => active,
    setMaxConcurrent: (value: number) => {
      maxConcurrent = Math.max(1, Math.floor(value));
      while (active < maxConcurrent && waiters.length > 0) {
        const next = waiters.shift()!;
        if (next.signal?.aborted) {
          next.resolve(false);
          continue;
        }
        if (next.onAbort && next.signal) next.signal.removeEventListener('abort', next.onAbort);
        active++;
        next.resolve(true);
      }
    },
  };
}
