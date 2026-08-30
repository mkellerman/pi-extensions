import * as path from 'node:path';
import { sanitizeTerminalString, truncateTerminalString } from './sanitize.js';
import type { CapabilityGrant, UsageSnapshot } from './types.js';

export const DIAGNOSTIC_LIMITS = {
  explicitPaths: 64,
  pathChars: 500,
  toolCalls: 256,
  toolNameChars: 120,
  toolInputChars: 2_000,
  duplicateGroups: 16,
  inspectedOutsidePaths: 32,
  renderedLines: 80,
} as const;

export interface ModelFacingTaskSnapshot {
  taskId: string;
  label: string;
  objective: string;
  rationale?: string;
  expectedEvidence: string[];
  nonGoals: string[];
  explicitPaths: string[];
  grant: CapabilityGrant;
}

export interface UserFacingTaskSnapshot {
  taskId: string;
  label: string;
  status: string;
  summary?: string;
  artifacts: string[];
  unresolved: string[];
  diagnostics?: PostRunDiagnostics;
}

export interface ToolCallSnapshot {
  name: string;
  input?: unknown;
  inputText?: string;
  cacheHit?: boolean;
  inspectedPaths?: string[];
}

export interface RuntimeObservationSnapshot {
  turns?: number;
  toolCalls?: ToolCallSnapshot[];
  usage?: UsageSnapshot;
}

export interface DuplicateToolCallDiagnostic {
  tool: string;
  count: number;
  cacheHits: number;
}

export interface TokenCategoryProportions {
  input: number;
  output: number;
  other: number;
}

export interface PostRunDiagnostics {
  turns: number;
  toolCalls: number;
  inspectedPathsOutsideExplicitPaths?: string[];
  duplicateExactToolCalls: DuplicateToolCallDiagnostic[];
  cacheHits: number;
  tokenCategoryProportions?: TokenCategoryProportions;
}

function boundedString(value: string, maxChars: number): string {
  return sanitizeTerminalString(value, { maxChars });
}

export function normalizeExplicitPaths(paths: readonly string[] | undefined, cwd = process.cwd()): string[] {
  if (!Array.isArray(paths)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of paths.slice(0, DIAGNOSTIC_LIMITS.explicitPaths)) {
    if (typeof item !== 'string' || item.includes('\0')) continue;
    const clean = boundedString(item, DIAGNOSTIC_LIMITS.pathChars);
    if (!clean) continue;
    const absolute = path.resolve(cwd, clean);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push(clean);
  }
  return out;
}

function stableStringify(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const seen = new WeakSet<object>();
  const normalize = (input: unknown): unknown => {
    if (!input || typeof input !== 'object') return input;
    if (seen.has(input)) return '[Circular]';
    seen.add(input);
    if (Array.isArray(input)) return input.map(normalize);
    const row = input as Record<string, unknown>;
    return Object.fromEntries(Object.keys(row).sort().map((key) => [key, normalize(row[key])]));
  };
  try {
    return truncateTerminalString(JSON.stringify(normalize(value)), DIAGNOSTIC_LIMITS.toolInputChars);
  } catch {
    return undefined;
  }
}

function exactToolFingerprint(call: ToolCallSnapshot): string | undefined {
  const input = call.inputText ?? stableStringify(call.input);
  if (input === undefined) return undefined;
  return `${boundedString(call.name, DIAGNOSTIC_LIMITS.toolNameChars)}\0${input}`;
}

function normalizePathForCompare(value: string, cwd: string): string | undefined {
  if (!value || value.includes('\0')) return undefined;
  return path.resolve(cwd, value);
}

function isInsideOrSame(candidate: string, explicit: string): boolean {
  const rel = path.relative(explicit, candidate);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function outsideExplicitPaths(inspected: string[], explicitPaths: string[], cwd: string): string[] | undefined {
  if (explicitPaths.length === 0 || inspected.length === 0) return undefined;
  const explicit = explicitPaths.flatMap((p) => {
    const normalized = normalizePathForCompare(p, cwd);
    return normalized ? [normalized] : [];
  });
  if (explicit.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const inspectedPath of inspected) {
    const normalized = normalizePathForCompare(inspectedPath, cwd);
    if (!normalized || explicit.some((allowed) => isInsideOrSame(normalized, allowed))) continue;
    const rendered = boundedString(inspectedPath, DIAGNOSTIC_LIMITS.pathChars);
    if (!rendered || seen.has(rendered)) continue;
    seen.add(rendered);
    out.push(rendered);
    if (out.length >= DIAGNOSTIC_LIMITS.inspectedOutsidePaths) break;
  }
  return out.length > 0 ? out : undefined;
}

function tokenProportions(usage: UsageSnapshot | undefined): TokenCategoryProportions | undefined {
  if (!usage || usage.totalTokens <= 0) return undefined;
  const input = Math.max(0, usage.inputTokens);
  const output = Math.max(0, usage.outputTokens);
  const other = Math.max(0, usage.totalTokens - input - output);
  const total = usage.totalTokens;
  const round = (n: number) => Math.round((n / total) * 1000) / 1000;
  return { input: round(input), output: round(output), other: round(other) };
}

export function buildPostRunDiagnostics(
  observation: RuntimeObservationSnapshot,
  options: { explicitPaths?: readonly string[]; cwd?: string } = {},
): PostRunDiagnostics {
  const cwd = options.cwd ?? process.cwd();
  const calls = (observation.toolCalls ?? []).slice(0, DIAGNOSTIC_LIMITS.toolCalls).map((call) => ({
    ...call,
    name: boundedString(call.name || 'tool', DIAGNOSTIC_LIMITS.toolNameChars),
  }));
  const duplicateMap = new Map<string, { tool: string; count: number; cacheHits: number }>();
  const inspected: string[] = [];
  let cacheHits = 0;
  for (const call of calls) {
    if (call.cacheHit) cacheHits++;
    for (const p of call.inspectedPaths ?? []) inspected.push(p);
    const fingerprint = exactToolFingerprint(call);
    if (!fingerprint) continue;
    const current = duplicateMap.get(fingerprint) ?? { tool: call.name, count: 0, cacheHits: 0 };
    current.count++;
    if (call.cacheHit) current.cacheHits++;
    duplicateMap.set(fingerprint, current);
  }
  const duplicateExactToolCalls = [...duplicateMap.values()]
    .filter((entry) => entry.count > 1)
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool))
    .slice(0, DIAGNOSTIC_LIMITS.duplicateGroups);
  return {
    turns: Math.max(0, Math.floor(observation.turns ?? 0)),
    toolCalls: calls.length,
    ...(outsideExplicitPaths(inspected, normalizeExplicitPaths(options.explicitPaths, cwd), cwd)
      ? { inspectedPathsOutsideExplicitPaths: outsideExplicitPaths(inspected, normalizeExplicitPaths(options.explicitPaths, cwd), cwd) }
      : {}),
    duplicateExactToolCalls,
    cacheHits,
    ...(tokenProportions(observation.usage) ? { tokenCategoryProportions: tokenProportions(observation.usage) } : {}),
  };
}

export function renderPostRunDiagnostics(diagnostics: PostRunDiagnostics): string[] {
  const lines = [
    `Post-run diagnostics: turns=${diagnostics.turns}; toolCalls=${diagnostics.toolCalls}; cacheHits=${diagnostics.cacheHits}`,
  ];
  if (diagnostics.duplicateExactToolCalls.length > 0) {
    lines.push(`Duplicate exact tool calls observed: ${diagnostics.duplicateExactToolCalls.map((d) => `${d.tool}×${d.count}`).join(', ')}`);
  }
  if (diagnostics.inspectedPathsOutsideExplicitPaths?.length) {
    lines.push(`Inspected paths outside explicit task paths: ${diagnostics.inspectedPathsOutsideExplicitPaths.join(', ')}`);
  }
  if (diagnostics.tokenCategoryProportions) {
    const p = diagnostics.tokenCategoryProportions;
    lines.push(`Token category proportions: input=${p.input}; output=${p.output}; other=${p.other}`);
  }
  return lines.slice(0, DIAGNOSTIC_LIMITS.renderedLines);
}
