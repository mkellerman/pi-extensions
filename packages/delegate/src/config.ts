import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_MAX_COST_USD, DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS, MAX_COST_USD, MAX_TOKENS, MAX_TIMEOUT_MS } from './capabilities.js';

export const MODEL_POLICIES = ['inherit', 'economy', 'balanced', 'highest-capability'] as const;
export type ModelPolicy = (typeof MODEL_POLICIES)[number];
export const TOKEN_ACCOUNTING_MODES = ['provider-total', 'uncached', 'input-output'] as const;
export type TokenAccountingMode = (typeof TOKEN_ACCOUNTING_MODES)[number];

export interface ModelPolicyMappings {
  economy?: string;
  balanced?: string;
  'highest-capability'?: string;
}

export interface CollapsedViewConfig { elapsed: boolean; tokens: boolean; cost: boolean; budget: boolean; activity: boolean; }

export interface DelegateConfigInput {
  timeoutMs?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  maxConcurrent?: number;
  softBudgetThresholds?: number[];
  tokenAccounting?: TokenAccountingMode;
  modelPolicy?: ModelPolicy;
  modelPolicies?: ModelPolicyMappings;
  collapsedView?: Partial<CollapsedViewConfig>;
  detachForegroundShortcut?: string | null;
  /** Legacy migration input. */
  detachForegroundWithCtrlB?: boolean;
}

export interface ResolvedDelegateConfig {
  timeoutMs: number;
  maxTokens: number;
  maxCostUsd: number;
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  maxConcurrent: number;
  softBudgetThresholds: number[];
  tokenAccounting: TokenAccountingMode;
  modelPolicy: ModelPolicy;
  modelPolicies: ModelPolicyMappings;
  collapsedView: CollapsedViewConfig;
  detachForegroundShortcut: string | null;
}

export const PACKAGE_DEFAULTS: ResolvedDelegateConfig = {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxTokens: DEFAULT_MAX_TOKENS,
  maxCostUsd: DEFAULT_MAX_COST_USD,
  maxConcurrent: 4,
  softBudgetThresholds: [0.5, 0.75, 0.9],
  tokenAccounting: 'provider-total',
  modelPolicy: 'inherit',
  modelPolicies: {},
  collapsedView: { elapsed: true, tokens: true, cost: true, budget: true, activity: true },
  detachForegroundShortcut: 'ctrl+shift+b',
};

function finite(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}
function bounded(value: unknown, fallback: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, finite(value) ?? fallback));
}
function optionalPositive(value: unknown, max: number): number | undefined {
  const number = finite(value);
  return number !== undefined && number > 0 ? Math.min(max, number) : undefined;
}
function thresholds(value: unknown, fallback: number[]): number[] {
  if (!Array.isArray(value)) return fallback;
  const result = [...new Set(value.flatMap((item) => {
    const number = finite(item);
    if (number === undefined) return [];
    const ratio = number > 1 ? number / 100 : number;
    return ratio > 0 && ratio < 1 ? [ratio] : [];
  }))].sort((a, b) => a - b);
  return result.length ? result : fallback;
}
export function normalizeDetachShortcut(value: unknown): string | null | undefined {
  if (value === null || value === 'off') return null;
  if (typeof value !== 'string') return undefined;
  const shortcut = value.trim().toLowerCase().replace(/\s+/g, '');
  if (!shortcut) return undefined;
  if (shortcut === 'off') return null;
  const parts = shortcut.split('+');
  const key = parts.pop()!;
  const modifiers = parts;
  const modifierOrder = ['ctrl', 'shift', 'alt', 'super'];
  if (new Set(modifiers).size !== modifiers.length || modifiers.some((part) => !modifierOrder.includes(part))) return undefined;
  const named = new Set(['escape', 'esc', 'enter', 'return', 'tab', 'space', 'backspace', 'delete', 'insert', 'clear', 'home', 'end', 'pageup', 'pagedown', 'up', 'down', 'left', 'right']);
  const validKey = /^[a-z0-9]$/.test(key) || /^f(?:[1-9]|1[0-2])$/.test(key) || named.has(key) || /^[`\-=\[\]\\;',./!@#$%^&*()_|~{}:<>?]$/.test(key);
  if (!validKey) return undefined;
  return [...modifiers].sort((left, right) => modifierOrder.indexOf(left) - modifierOrder.indexOf(right)).concat(key).join('+');
}

function policy(value: unknown): ModelPolicy | undefined {
  return typeof value === 'string' && MODEL_POLICIES.includes(value as ModelPolicy) ? value as ModelPolicy : undefined;
}
function accounting(value: unknown): TokenAccountingMode | undefined {
  return typeof value === 'string' && TOKEN_ACCOUNTING_MODES.includes(value as TokenAccountingMode) ? value as TokenAccountingMode : undefined;
}
function mappings(value: unknown): ModelPolicyMappings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const row = value as Record<string, unknown>;
  const out: ModelPolicyMappings = {};
  for (const key of ['economy', 'balanced', 'highest-capability'] as const) {
    if (typeof row[key] === 'string' && row[key].trim()) out[key] = row[key].trim();
  }
  return out;
}
function layer(value: unknown): DelegateConfigInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const row = value as Record<string, unknown>;
  return {
    ...(finite(row.timeoutMs) !== undefined ? { timeoutMs: finite(row.timeoutMs) } : {}),
    ...(finite(row.maxTokens) !== undefined ? { maxTokens: finite(row.maxTokens) } : {}),
    ...(finite(row.maxCostUsd) !== undefined ? { maxCostUsd: finite(row.maxCostUsd) } : {}),
    ...(finite(row.maxTotalTokens) !== undefined ? { maxTotalTokens: finite(row.maxTotalTokens) } : {}),
    ...(finite(row.maxTotalCostUsd) !== undefined ? { maxTotalCostUsd: finite(row.maxTotalCostUsd) } : {}),
    ...(finite(row.maxConcurrent) !== undefined ? { maxConcurrent: finite(row.maxConcurrent) } : {}),
    ...(Array.isArray(row.softBudgetThresholds) ? { softBudgetThresholds: row.softBudgetThresholds as number[] } : {}),
    ...(accounting(row.tokenAccounting) ? { tokenAccounting: accounting(row.tokenAccounting) } : {}),
    ...(policy(row.modelPolicy) ? { modelPolicy: policy(row.modelPolicy) } : {}),
    ...(row.modelPolicies ? { modelPolicies: mappings(row.modelPolicies) } : {}),
    ...(row.collapsedView && typeof row.collapsedView === 'object' && !Array.isArray(row.collapsedView)
      ? { collapsedView: Object.fromEntries(Object.entries(row.collapsedView as Record<string, unknown>).filter(([key, value]) => ['elapsed', 'tokens', 'cost', 'budget', 'activity'].includes(key) && typeof value === 'boolean')) as Partial<CollapsedViewConfig> }
      : {}),
    ...(normalizeDetachShortcut(row.detachForegroundShortcut) !== undefined ? { detachForegroundShortcut: normalizeDetachShortcut(row.detachForegroundShortcut) } : {}),
    ...(row.detachForegroundShortcut === undefined && typeof row.detachForegroundWithCtrlB === 'boolean' ? { detachForegroundShortcut: row.detachForegroundWithCtrlB ? 'ctrl+b' : null } : {}),
  };
}

export function readDelegateEnv(env: NodeJS.ProcessEnv = process.env): DelegateConfigInput {
  let modelPolicies: unknown;
  let softBudgetThresholds: unknown;
  let collapsedView: unknown;
  try { modelPolicies = env.PI_DELEGATE_MODEL_POLICIES ? JSON.parse(env.PI_DELEGATE_MODEL_POLICIES) : undefined; } catch { modelPolicies = undefined; }
  try { softBudgetThresholds = env.PI_DELEGATE_SOFT_BUDGET_THRESHOLDS ? JSON.parse(env.PI_DELEGATE_SOFT_BUDGET_THRESHOLDS) : undefined; } catch { softBudgetThresholds = undefined; }
  try { collapsedView = env.PI_DELEGATE_COLLAPSED_VIEW ? JSON.parse(env.PI_DELEGATE_COLLAPSED_VIEW) : undefined; } catch { collapsedView = undefined; }
  return layer({
    timeoutMs: env.PI_DELEGATE_TIMEOUT_MS,
    maxTokens: env.PI_DELEGATE_MAX_TOKENS,
    maxCostUsd: env.PI_DELEGATE_MAX_COST_USD,
    maxTotalTokens: env.PI_DELEGATE_MAX_TOTAL_TOKENS,
    maxTotalCostUsd: env.PI_DELEGATE_MAX_TOTAL_COST_USD,
    maxConcurrent: env.PI_DELEGATE_MAX_CONCURRENT,
    softBudgetThresholds,
    tokenAccounting: env.PI_DELEGATE_TOKEN_ACCOUNTING,
    modelPolicy: env.PI_DELEGATE_MODEL_POLICY,
    modelPolicies,
    collapsedView,
    detachForegroundShortcut: env.PI_DELEGATE_DETACH_SHORTCUT ?? (env.PI_DELEGATE_DETACH_CTRL_B === undefined ? undefined : (/^(1|true|yes|on)$/i.test(env.PI_DELEGATE_DETACH_CTRL_B) ? 'ctrl+b' : null)),
  });
}

export function readDelegateConfigFile(file: string): DelegateConfigInput {
  try { return layer(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return {}; }
}

export interface DelegateConfigFileIo {
  mkdirSync(path: string, options: { recursive: true; mode: number }): void;
  writeFileSync(path: string, data: string, options: { encoding: 'utf8'; mode: number }): void;
  renameSync(oldPath: string, newPath: string): void;
  chmodSync(path: string, mode: number): void;
  rmSync(path: string, options: { force: true }): void;
  now(): number;
  pid: number;
  platform: NodeJS.Platform;
}

function defaultConfigFileIo(): DelegateConfigFileIo {
  return {
    mkdirSync: fs.mkdirSync,
    writeFileSync: fs.writeFileSync,
    renameSync: fs.renameSync,
    chmodSync: fs.chmodSync,
    rmSync: fs.rmSync,
    now: Date.now,
    pid: process.pid,
    platform: process.platform,
  };
}

export function writeDelegateConfigFile(file: string, config: DelegateConfigInput, io: DelegateConfigFileIo = defaultConfigFileIo()): void {
  const dir = path.dirname(file);
  io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${io.pid}.${io.now()}.tmp`);
  const payload = `${JSON.stringify(layer(config), null, 2)}\n`;
  try {
    io.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      if (io.platform !== 'win32') io.chmodSync(tmp, 0o600);
    } catch {
      // best-effort permission hardening
    }
    io.renameSync(tmp, file);
    try {
      if (io.platform !== 'win32') io.chmodSync(file, 0o600);
    } catch {
      // best-effort permission hardening
    }
  } catch (error) {
    try { io.rmSync(tmp, { force: true }); } catch { /* ignore cleanup */ }
    throw error;
  }
}

export function defaultConfigPath(agentDir = path.join(os.homedir(), '.pi', 'agent')): string {
  return path.join(agentDir, 'delegate.json');
}

export function resolveDelegateConfig(options: { explicit?: DelegateConfigInput; file?: DelegateConfigInput; env?: NodeJS.ProcessEnv } = {}): ResolvedDelegateConfig {
  const fromEnv = readDelegateEnv(options.env);
  const fromFile = layer(options.file);
  const explicit = layer(options.explicit);
  const merged = { ...PACKAGE_DEFAULTS, ...fromEnv, ...fromFile, ...explicit };
  const modelPolicies = { ...PACKAGE_DEFAULTS.modelPolicies, ...fromEnv.modelPolicies, ...fromFile.modelPolicies, ...explicit.modelPolicies };
  const collapsedView = { ...PACKAGE_DEFAULTS.collapsedView, ...fromEnv.collapsedView, ...fromFile.collapsedView, ...explicit.collapsedView };
  return {
    timeoutMs: Math.floor(bounded(merged.timeoutMs, PACKAGE_DEFAULTS.timeoutMs, 1_000, MAX_TIMEOUT_MS)),
    maxTokens: Math.floor(bounded(merged.maxTokens, PACKAGE_DEFAULTS.maxTokens, 1_000, MAX_TOKENS)),
    maxCostUsd: bounded(merged.maxCostUsd, PACKAGE_DEFAULTS.maxCostUsd, 0.01, MAX_COST_USD),
    ...(optionalPositive(merged.maxTotalTokens, MAX_TOKENS * 8) !== undefined ? { maxTotalTokens: Math.floor(optionalPositive(merged.maxTotalTokens, MAX_TOKENS * 8)!) } : {}),
    ...(optionalPositive(merged.maxTotalCostUsd, MAX_COST_USD * 8) !== undefined ? { maxTotalCostUsd: optionalPositive(merged.maxTotalCostUsd, MAX_COST_USD * 8)! } : {}),
    maxConcurrent: Math.floor(bounded(merged.maxConcurrent, PACKAGE_DEFAULTS.maxConcurrent, 1, 8)),
    softBudgetThresholds: thresholds(merged.softBudgetThresholds, PACKAGE_DEFAULTS.softBudgetThresholds),
    tokenAccounting: accounting(merged.tokenAccounting) ?? PACKAGE_DEFAULTS.tokenAccounting,
    modelPolicy: policy(merged.modelPolicy) ?? PACKAGE_DEFAULTS.modelPolicy,
    modelPolicies,
    collapsedView,
    detachForegroundShortcut: merged.detachForegroundShortcut === undefined ? PACKAGE_DEFAULTS.detachForegroundShortcut : merged.detachForegroundShortcut,
  };
}

export function resolveModelPolicy(policyName: ModelPolicy, modelPolicies: ModelPolicyMappings): string | undefined {
  return policyName === 'inherit' ? undefined : modelPolicies[policyName];
}

