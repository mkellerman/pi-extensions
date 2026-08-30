import * as fs from 'node:fs';
import * as path from 'node:path';
import { DynamicBorder, getAgentDir, getSettingsListTheme, keyHint, type ExtensionAPI, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { Container, Key, type KeyId, type SelectItem, SelectList, type SettingItem, SettingsList, Text, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import { admit, AdmissionRefusalError } from './admission.js';
import { DEFAULT_PARENT_GRANT } from './capabilities.js';
import { defaultConfigPath, readDelegateConfigFile, resolveDelegateConfig, resolveModelPolicy, writeDelegateConfigFile, type CollapsedViewConfig, type DelegateConfigInput } from './config.js';
import { buildPostRunDiagnostics, renderPostRunDiagnostics } from './diagnostics.js';
import { EVIDENCE_LIMITS, normalizeEvidence } from './evidence.js';
import { queryRunsForBrowser, latestForegroundControlForOwner, selectChildForBrowser, summarizeRunForBrowser, type BrowserBudgetCause, type BrowserFailureClass, type BrowserRunFilters } from './browser-query.js';
import { delegateToolResult as result } from './coordinator.js';
import { DelegateToolParametersSchema, EvidenceSchema } from './contracts.js';
import { RunRegistry } from './lifecycle.js';
import { createDelegateFooterCoordinator } from './footer.js';
import { abortLineage, partialEvidenceForSettlement, settlementCauseFromFailure, sharedBudgetCauseFromUsage, type SettlementCause } from './settlement.js';
import { steeringEvent, validateSteeringRequest } from './steering.js';
import { STEERING_REQUEST_SCHEMA_VERSION } from './types.js';
import { collapsedRunMetrics as renderCollapsedRunMetrics, renderChildren, renderResultBody, sanitizeRenderedChildContent, short } from './render.js';
import type { BudgetSnapshot, ChildSnapshot, DelegateRunSnapshot, DelegateTask, EvidencePacket, SharedBudgetRequest, UsageSnapshot } from './types.js';
import { MAX_DELEGATE_TASKS } from './types.js';
import { createSubagentRuntime, readRunArtifacts, sweepRunArtifactsOnce } from './runtime/subagents.js';
import { accountedTokens, aggregateAccountedTokens } from './token-accounting.js';

export * from './admission.js';
export * from './capabilities.js';
export * from './diagnostics.js';
export * from './browser-query.js';
export * from './config.js';
export * from './contracts.js';
export * from './coordinator.js';
export * from './evidence.js';
export * from './footer.js';
export * from './lifecycle.js';
export * from './ownership.js';
export * from './render.js';
export * from './types.js';
export * from './token-accounting.js';

const AGENT_DIR = getAgentDir();
const CONFIG_PATH = defaultConfigPath(AGENT_DIR);
let delegateConfig = resolveDelegateConfig({ file: readDelegateConfigFile(CONFIG_PATH) });
const ARTIFACTS_ROOT = path.join(AGENT_DIR, 'subagent-runs');
const runtime = createSubagentRuntime({ namespace: 'delegate', artifactsDir: ARTIFACTS_ROOT, maxConcurrent: delegateConfig.maxConcurrent });
const REGISTERED_DETACH_SHORTCUT = delegateConfig.detachForegroundShortcut;
const registry = new RunRegistry(path.join(getAgentDir(), 'delegate-runs', 'registry.json'));
const controllers = new Map<string, { controller: AbortController; ownerSession?: string }>();
const foregroundControls = new Map<string, { run: DelegateRunSnapshot; ownerSession?: string; createdAt: number; detach: () => void }>();
let publishDelegateState: (ownerSession?: string, force?: boolean) => void = () => undefined;

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
type RenderDetails = DelegateRunSnapshot & { action?: string };

function textComponent(previous: unknown, content: string): Text {
  const component = previous instanceof Text ? previous : new Text('', 0, 0);
  component.setText(content);
  return component;
}

export function parseDelegateCommandArgs(args: string): { mode: 'settings' | 'prompt' | 'browser'; prompt?: string } {
  const trimmed = args.trim();
  if (!trimmed) return { mode: 'browser' };
  if (trimmed === 'settings') return { mode: 'settings' };
  return { mode: 'prompt', prompt: trimmed };
}

function reloadDelegateConfig(): void {
  delegateConfig = resolveDelegateConfig({ file: readDelegateConfigFile(CONFIG_PATH) });
  runtime.setMaxConcurrent(delegateConfig.maxConcurrent);
}

export function collapsedRunMetrics(run: DelegateRunSnapshot, visible: CollapsedViewConfig = delegateConfig.collapsedView): string[] {
  return renderCollapsedRunMetrics(run, visible);
}

function childDoctrine(task: ReturnType<typeof admit>['tasks'][number], sharedBudget?: BudgetSnapshot): string {
  return [
    'You are a bounded child agent working for a parent agent.',
    'Complete only the assigned objective. Respect the non-goals and capability summary below.',
    'Do not attempt to broaden permissions or spawn more agents.',
    'Your entire final response must be one JSON object with exactly this shape; do not add fields or markdown:',
    '{"schemaVersion":"delegate.evidence.v1","status":"complete","summary":"short plain-text summary","claims":[{"claim":"one grounded finding","confidence":0.9,"citations":["path:line or source"]}],"artifacts":[{"kind":"file","path":"path/to/file","description":"optional description"}],"commands":["exact command run"],"unresolved":[]}',
    'Allowed status values are exactly: complete, partial, blocked, failed. Never use completed.',
    'Required top-level fields are exactly: schemaVersion, status, summary, claims, artifacts, commands, unresolved. Use empty arrays when there are no entries.',
    'Allowed artifact kind values are exactly: file, patch, test, log, reference. Confidence must be a number from 0 to 1.',
    'Ground claims in exact files, commands, tests, or sources. summary must be a string, not an object.',
    'Evidence sufficiency doctrine: finish once the expected evidence is satisfied unless additional work would materially improve confidence or meet an explicit requirement. Do not continue merely to spend remaining context or budget.',
    task.expectedEvidence?.length ? 'Use expectedEvidence as your operational completion checklist; if a budget/time limit approaches, prioritize satisfying missing expected evidence over optional exploration.' : '',
    task.grant.mutation === 'none' || task.grant.mutation === 'patch' ? 'Use the delegate_search tool for efficient read-only recursive search instead of repeatedly reading whole files.' : '',
    `Capability summary: mutation=${task.grant.mutation}; tools=${task.grant.tools?.join(',') ?? 'pi built-ins'}; timeoutMs=${task.grant.timeoutMs}; maxTokens=${task.grant.maxTokens}; maxCostUsd=$${task.grant.maxCostUsd}${task.grant.allowedPaths ? `; allowedPaths=${task.grant.allowedPaths.join(',')}` : ''}${task.grant.readRoots ? `; readRoots=${task.grant.readRoots.join(',')}` : ''}${task.grant.searchRoots ? `; searchRoots=${task.grant.searchRoots.join(',')}` : ''}.`,
    sharedBudget ? `Shared fan-out budget: maxTotalTokens=${sharedBudget.maxTotalTokens ?? 'unbounded'}; maxTotalCostUsd=${sharedBudget.maxTotalCostUsd ?? 'unbounded'}. Runtime reports live usage to the supervisor; there is no separate inbound warning channel, so the supervisor may abort promptly with a shared-budget reason as the aggregate limit is reached.` : '',
    task.rationale ? `Delegation rationale: ${task.rationale}` : '',
    task.expectedEvidence?.length ? `Expected evidence: ${task.expectedEvidence.join('; ')}` : '',
    task.explicitPaths?.length ? `Explicit task paths for diagnostics (not scope restriction): ${task.explicitPaths.join('; ')}` : '',
    task.nonGoals?.length ? `Non-goals: ${task.nonGoals.join('; ')}` : '',
  ].filter(Boolean).join('\n');
}

function sameUsage(left: UsageSnapshot | undefined, right: UsageSnapshot | undefined): boolean {
  return (left?.inputTokens ?? 0) === (right?.inputTokens ?? 0)
    && (left?.outputTokens ?? 0) === (right?.outputTokens ?? 0)
    && (left?.cacheReadTokens ?? 0) === (right?.cacheReadTokens ?? 0)
    && (left?.cacheWriteTokens ?? 0) === (right?.cacheWriteTokens ?? 0)
    && (left?.totalTokens ?? 0) === (right?.totalTokens ?? 0)
    && (left?.cost ?? 0) === (right?.cost ?? 0)
    && (left?.cost === undefined) === (right?.cost === undefined);
}

function normalizeSharedBudget(value: SharedBudgetRequest | undefined): BudgetSnapshot | undefined {
  const budget: BudgetSnapshot = {};
  if (typeof value?.maxTotalTokens === 'number' && Number.isFinite(value.maxTotalTokens) && value.maxTotalTokens > 0) {
    budget.maxTotalTokens = Math.floor(value.maxTotalTokens);
  }
  if (typeof value?.maxTotalCostUsd === 'number' && Number.isFinite(value.maxTotalCostUsd) && value.maxTotalCostUsd > 0) {
    budget.maxTotalCostUsd = value.maxTotalCostUsd;
  }
  return budget.maxTotalTokens !== undefined || budget.maxTotalCostUsd !== undefined ? budget : undefined;
}

function normalizeUsage(value: UsageSnapshot | undefined): UsageSnapshot | undefined {
  if (!value) return undefined;
  const usage: UsageSnapshot = {
    inputTokens: value.inputTokens ?? 0,
    outputTokens: value.outputTokens ?? 0,
    ...(typeof value.cacheReadTokens === 'number' ? { cacheReadTokens: value.cacheReadTokens } : {}),
    ...(typeof value.cacheWriteTokens === 'number' ? { cacheWriteTokens: value.cacheWriteTokens } : {}),
    totalTokens: value.totalTokens ?? 0,
  };
  if (typeof value.cost === 'number') usage.cost = value.cost;
  return usage;
}

function sumChildUsage(children: ChildSnapshot[]): UsageSnapshot | undefined {
  let seen = false;
  const usage: UsageSnapshot = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const child of children) {
    if (!child.usage) continue;
    seen = true;
    usage.inputTokens += child.usage.inputTokens;
    usage.outputTokens += child.usage.outputTokens;
    if (typeof child.usage.cacheReadTokens === 'number') usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + child.usage.cacheReadTokens;
    if (typeof child.usage.cacheWriteTokens === 'number') usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + child.usage.cacheWriteTokens;
    usage.totalTokens += child.usage.totalTokens;
    if (typeof child.usage.cost === 'number') usage.cost = (usage.cost ?? 0) + child.usage.cost;
  }
  return seen ? usage : undefined;
}

function runAccountedTokens(run: DelegateRunSnapshot): number {
  return aggregateAccountedTokens(run.children, run.budget?.tokenAccounting ?? delegateConfig.tokenAccounting);
}

function refreshRunUsage(run: DelegateRunSnapshot): boolean {
  let changed = false;
  const runUsage = sumChildUsage(run.children);
  if (!sameUsage(run.usage, runUsage)) {
    if (runUsage) run.usage = runUsage;
    else delete run.usage;
    changed = true;
  }
  const budget = run.budget;
  if (budget && runUsage) {
    const budgetTokens = runAccountedTokens(run);
    if (budget.accountedTokens !== budgetTokens) { budget.accountedTokens = budgetTokens; changed = true; }
    const tokenPercent = budget.maxTotalTokens ? Math.min(999, (budgetTokens / budget.maxTotalTokens) * 100) : undefined;
    const costPercent = budget.maxTotalCostUsd && typeof runUsage.cost === 'number' ? Math.min(999, (runUsage.cost / budget.maxTotalCostUsd) * 100) : undefined;
    if (budget.tokenPercent !== tokenPercent) { budget.tokenPercent = tokenPercent; changed = true; }
    if (budget.costPercent !== costPercent) { budget.costPercent = costPercent; changed = true; }
  }
  const now = run.completedAt ?? Date.now();
  const elapsedMs = Math.max(0, now - run.createdAt);
  const turns = run.children.reduce((sum, child) => sum + (child.turns ?? 0), 0);
  const toolCalls = run.children.reduce((sum, child) => sum + (child.toolCalls ?? 0), 0);
  const lastActivityAt = run.children.reduce<number | undefined>((latest, child) => child.lastActivityAt === undefined ? latest : Math.max(latest ?? 0, child.lastActivityAt), undefined);
  if (run.elapsedMs !== elapsedMs) { run.elapsedMs = elapsedMs; changed = true; }
  if (run.turns !== turns) { run.turns = turns; changed = true; }
  if (run.toolCalls !== toolCalls) { run.toolCalls = toolCalls; changed = true; }
  if (run.lastActivityAt !== lastActivityAt) {
    if (lastActivityAt === undefined) delete run.lastActivityAt;
    else run.lastActivityAt = lastActivityAt;
    changed = true;
  }
  return changed;
}

function sharedBudgetExhaustion(run: DelegateRunSnapshot): string | undefined {
  const budget = run.budget;
  const usage = run.usage;
  if (!budget || !usage) return undefined;
  if (budget.reason) return budget.reason;
  const accountedTokens = runAccountedTokens(run);
  if (budget.maxTotalTokens !== undefined && accountedTokens >= budget.maxTotalTokens) {
    return `Shared token budget exhausted: ${accountedTokens} budget-accounted tokens reached maxTotalTokens ${budget.maxTotalTokens} (${usage.totalTokens} provider-total tokens).`;
  }
  if (budget.maxTotalCostUsd !== undefined && typeof usage.cost === 'number' && usage.cost >= budget.maxTotalCostUsd) {
    return `Shared cost budget exhausted: aggregate cost $${usage.cost.toFixed(6)} reached maxTotalCostUsd $${budget.maxTotalCostUsd}.`;
  }
  return undefined;
}

function partialBudgetEvidence(reason: string, cause?: SettlementCause, children: readonly ChildSnapshot[] = []): EvidencePacket {
  if (cause) return partialEvidenceForSettlement(cause, abortLineage(children, cause).affectedChildren, abortLineage(children, cause).validPartialEvidence);
  const packet = normalizeEvidence(undefined, reason);
  packet.status = 'partial';
  packet.summary = reason;
  packet.unresolved = [reason, 'Shared fan-out budget was exhausted; queued children were not admitted and active children were aborted into partial evidence.'];
  return packet;
}

function appendRunEvent(run: DelegateRunSnapshot, input: Parameters<RunRegistry['appendEvent']>[1]): void {
  registry.appendEvent(run, input);
}

function reconcileRuntimeRecords(run: DelegateRunSnapshot): boolean {
  let changed = false;
  const records = new Map(runtime.listRuns().map((record) => [record.runId, record]));
  for (const child of run.children) {
    if (!child.runtimeRunId) continue;
    const record = records.get(child.runtimeRunId);
    if (!record) continue;
    if ((child.status === 'queued' || child.status === 'running') && record.status === 'running' && child.status !== 'running') {
      child.status = 'running';
      changed = true;
    }
    const usage = normalizeUsage(record.usage);
    if (!sameUsage(child.usage, usage)) {
      if (usage) child.usage = usage;
      else delete child.usage;
      changed = true;
    }
    const elapsedMs = (record.endedAt ?? Date.now()) - (record.runningAt ?? record.queuedAt ?? record.startedAt);
    if (child.elapsedMs !== elapsedMs) { child.elapsedMs = elapsedMs; changed = true; }
    if (child.turns !== (record.turnCount ?? 0)) { child.turns = record.turnCount ?? 0; changed = true; }
    if (child.toolCalls !== (record.toolCallCount ?? 0)) { child.toolCalls = record.toolCallCount ?? 0; changed = true; }
    if (child.lastActivityAt !== record.lastActivityAt) {
      if (record.lastActivityAt === undefined) delete child.lastActivityAt;
      else child.lastActivityAt = record.lastActivityAt;
      changed = true;
    }
  }
  if (refreshRunUsage(run)) changed = true;
  return changed;
}

function publicSnapshot(run: DelegateRunSnapshot): DelegateRunSnapshot {
  reconcileRuntimeRecords(run);
  return JSON.parse(JSON.stringify(run)) as DelegateRunSnapshot;
}

function attachPatch(packet: EvidencePacket, runtimeRunId: string): { status: 'attached' | 'missing' | 'none'; patchPath?: string; changedFiles?: number } {
  const record = runtime.listRuns().find((candidate) => candidate.runId === runtimeRunId);
  const artifact = readRunArtifacts(ARTIFACTS_ROOT).find((candidate) => candidate.runId === runtimeRunId);
  const patchPath = record?.worktree?.patchPath ?? artifact?.worktree?.patchPath;
  const changedFiles = record?.worktree?.changedFiles ?? artifact?.worktree?.changedFiles;
  if (!patchPath) return { status: 'none', changedFiles };
  if (fs.existsSync(patchPath)) {
    if (!packet.artifacts.some((artifact) => artifact.path === patchPath)) {
      packet.artifacts.push({ kind: 'patch', path: patchPath, description: 'Isolated worktree handoff patch' });
    }
    return { status: 'attached', patchPath, changedFiles };
  }
  return { status: 'missing', patchPath, changedFiles };
}

function attachDiagnostics(child: ChildSnapshot, task: ReturnType<typeof admit>['tasks'][number], cwd: string): void {
  if (!child.runtimeRunId) return;
  const record = runtime.listRuns().find((candidate) => candidate.runId === child.runtimeRunId);
  const transcript = record?.transcript ?? [];
  const diagnostics = buildPostRunDiagnostics({
    turns: transcript.filter((entry) => entry.kind === 'turn').length,
    toolCalls: transcript.filter((entry) => entry.kind === 'tool').flatMap((entry) => entry.toolCall ? [entry.toolCall] : [{ name: entry.label }]),
    usage: child.usage ?? record?.usage,
  }, { explicitPaths: task.explicitPaths, cwd });
  child.diagnostics = diagnostics;
  if (child.evidence) {
    const lines = renderPostRunDiagnostics(diagnostics);
    for (const line of lines) {
      if (child.evidence.unresolved.length >= EVIDENCE_LIMITS.unresolved) break;
      child.evidence.unresolved.push(line);
    }
  }
}

function settingsInputFromResolved(): DelegateConfigInput {
  const input: DelegateConfigInput = {
    timeoutMs: delegateConfig.timeoutMs,
    maxTokens: delegateConfig.maxTokens,
    maxCostUsd: delegateConfig.maxCostUsd,
    maxConcurrent: delegateConfig.maxConcurrent,
    softBudgetThresholds: delegateConfig.softBudgetThresholds,
    tokenAccounting: delegateConfig.tokenAccounting,
    modelPolicy: delegateConfig.modelPolicy,
    modelPolicies: delegateConfig.modelPolicies,
    collapsedView: delegateConfig.collapsedView,
    detachForegroundShortcut: delegateConfig.detachForegroundShortcut,
  };
  if (delegateConfig.maxTotalTokens !== undefined) input.maxTotalTokens = delegateConfig.maxTotalTokens;
  if (delegateConfig.maxTotalCostUsd !== undefined) input.maxTotalCostUsd = delegateConfig.maxTotalCostUsd;
  return input;
}

function settingItems(): SettingItem[] {
  const bool = (value: boolean) => value ? 'on' : 'off';
  return [
    { id: 'collapsedView.elapsed', label: 'Collapsed: elapsed time', currentValue: bool(delegateConfig.collapsedView.elapsed), values: ['on', 'off'] },
    { id: 'collapsedView.tokens', label: 'Collapsed: token usage', currentValue: bool(delegateConfig.collapsedView.tokens), values: ['on', 'off'] },
    { id: 'collapsedView.cost', label: 'Collapsed: cost', currentValue: bool(delegateConfig.collapsedView.cost), values: ['on', 'off'] },
    { id: 'collapsedView.budget', label: 'Collapsed: budget limits', currentValue: bool(delegateConfig.collapsedView.budget), values: ['on', 'off'] },
    { id: 'collapsedView.activity', label: 'Collapsed: running activity', currentValue: bool(delegateConfig.collapsedView.activity), values: ['on', 'off'] },
    { id: 'detachForegroundShortcut', label: 'Move active delegation to background', currentValue: delegateConfig.detachForegroundShortcut ?? 'off', values: ['ctrl+b', 'ctrl+shift+b', 'alt+b', 'off'] },
    { id: 'modelPolicy', label: 'Default model policy', currentValue: delegateConfig.modelPolicy, values: ['inherit', 'economy', 'balanced', 'highest-capability'] },
    { id: 'tokenAccounting', label: 'Token accounting', currentValue: delegateConfig.tokenAccounting, values: ['provider-total', 'uncached', 'input-output'] },
    { id: 'maxConcurrent', label: 'Max concurrent children', currentValue: String(delegateConfig.maxConcurrent), values: ['1', '2', '3', '4', '5', '6', '7', '8'] },
  ];
}

function applySetting(config: DelegateConfigInput, id: string, value: string): DelegateConfigInput {
  const next: DelegateConfigInput = JSON.parse(JSON.stringify(config)) as DelegateConfigInput;
  if (id.startsWith('collapsedView.')) {
    const key = id.slice('collapsedView.'.length) as keyof CollapsedViewConfig;
    next.collapsedView = { ...(next.collapsedView ?? {}), [key]: value === 'on' };
  } else if (id === 'detachForegroundShortcut') {
    next.detachForegroundShortcut = value === 'off' ? null : value;
  } else if (id === 'maxConcurrent') {
    next.maxConcurrent = Number(value);
  } else if (id === 'modelPolicy') {
    next.modelPolicy = value as DelegateConfigInput['modelPolicy'];
  } else if (id === 'tokenAccounting') {
    next.tokenAccounting = value as DelegateConfigInput['tokenAccounting'];
  }
  return next;
}

async function showSettingsPanel(ctx: ExtensionContext): Promise<void> {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify(`Delegate settings are stored in ${CONFIG_PATH}. Interactive settings require TUI mode.`, 'warning');
    return;
  }
  let draft = settingsInputFromResolved();
  await ctx.ui.custom((_tui, theme, _kb, done) => {
    let container = new Container();
    let settingsList: SettingsList;
    const rebuild = () => {
      const resolved = resolveDelegateConfig({ file: draft });
      container = new Container();
      container.addChild(new DynamicBorder((s: string) => theme.fg('accent', s)));
      container.addChild(new Text(theme.fg('accent', theme.bold('Delegate Settings')), 1, 0));
      container.addChild(new Text(theme.fg('dim', `Persisted safely to ${CONFIG_PATH}`), 1, 0));
      const items = settingItems().map((item) => {
        if (item.id === 'modelPolicy') return { ...item, currentValue: resolved.modelPolicy };
        if (item.id === 'tokenAccounting') return { ...item, currentValue: resolved.tokenAccounting };
        if (item.id === 'maxConcurrent') return { ...item, currentValue: String(resolved.maxConcurrent) };
        if (item.id === 'detachForegroundShortcut') return { ...item, currentValue: resolved.detachForegroundShortcut ?? 'off' };
        const key = item.id.slice('collapsedView.'.length) as keyof CollapsedViewConfig;
        return { ...item, currentValue: resolved.collapsedView[key] ? 'on' : 'off' };
      });
      settingsList = new SettingsList(items, Math.min(items.length + 2, 14), getSettingsListTheme(), (id, newValue) => {
        draft = applySetting(draft, id, newValue);
        writeDelegateConfigFile(CONFIG_PATH, draft);
        reloadDelegateConfig();
        rebuild();
      }, () => done(undefined), { enableSearch: true });
      container.addChild(settingsList);
      container.addChild(new Text(theme.fg('dim', 'enter cycle/edit • esc close • shortcut changes require /reload • custom keys can be set in the JSON file'), 1, 0));
      container.addChild(new DynamicBorder((s: string) => theme.fg('accent', s)));
    };
    rebuild();
    return {
      render: (width: number) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => { settingsList.handleInput?.(data); _tui.requestRender(); },
    };
  });
}

function runSummary(run: DelegateRunSnapshot): string {
  return summarizeRunForBrowser(run, { metrics: collapsedRunMetrics(run) });
}

const BROWSER_STATUS_FILTERS = [undefined, 'running', 'completed', 'partial', 'failed', 'cancelled', 'blocked'] as const;
const BROWSER_FAILURE_FILTERS = [undefined, 'timeout', 'child-budget', 'shared-budget', 'evidence', 'cancellation', 'handoff', 'unknown'] as const;
const BROWSER_BUDGET_FILTERS = [undefined, 'child-token', 'child-cost', 'shared-token', 'shared-cost', 'unknown'] as const;

type BrowserFilterState = {
  statusIndex: number;
  failureIndex: number;
  budgetIndex: number;
};

function browserFiltersFromState(state: BrowserFilterState): BrowserRunFilters {
  const filters: BrowserRunFilters = {};
  const status = BROWSER_STATUS_FILTERS[state.statusIndex];
  const failureClass = BROWSER_FAILURE_FILTERS[state.failureIndex];
  const budgetCause = BROWSER_BUDGET_FILTERS[state.budgetIndex];
  if (status) filters.status = status;
  if (failureClass) filters.failureClass = failureClass;
  if (budgetCause) filters.budgetCause = budgetCause;
  return filters;
}

function cycleBrowserFilter(state: BrowserFilterState, key: keyof BrowserFilterState): void {
  const size = key === 'statusIndex' ? BROWSER_STATUS_FILTERS.length : key === 'failureIndex' ? BROWSER_FAILURE_FILTERS.length : BROWSER_BUDGET_FILTERS.length;
  state[key] = (state[key] + 1) % size;
}

function browserFilterLabel(state: BrowserFilterState): string {
  return [
    `status=${BROWSER_STATUS_FILTERS[state.statusIndex] ?? 'all'}`,
    `failure=${BROWSER_FAILURE_FILTERS[state.failureIndex] ?? 'all'}`,
    `budget=${BROWSER_BUDGET_FILTERS[state.budgetIndex] ?? 'all'}`,
  ].join(' • ');
}

function runtimeTranscriptLines(runtimeRunId: string | undefined): string[] {
  if (!runtimeRunId) return [];
  const record = runtime.listRuns().find((candidate) => candidate.runId === runtimeRunId);
  const artifact = readRunArtifacts(ARTIFACTS_ROOT).find((candidate) => candidate.runId === runtimeRunId);
  const lines: string[] = [];
  if (record?.sessionFile) lines.push(`session: ${record.sessionFile}`);
  if (artifact?.output) lines.push('', sanitizeRenderedChildContent(artifact.output));
  if (record?.transcript?.length) {
    lines.push('', 'activity:');
    for (const entry of record.transcript) lines.push(`- ${sanitizeRenderedChildContent(entry.label, 200)}`);
  }
  return lines;
}

function childViewLines(run: DelegateRunSnapshot, child: ChildSnapshot): string[] {
  const lines = [
    `Delegate run ${run.runId}`,
    `Child ${child.childId} (${child.status})`,
    `Task: ${sanitizeRenderedChildContent(child.label || child.taskId, 500)}`,
    '',
  ];
  if (child.evidence) {
    lines.push(`Evidence: ${child.evidence.status}`, child.evidence.summary, '');
    for (const claim of child.evidence.claims) lines.push(`• ${claim.claim}${claim.citations.length ? ` [${claim.citations.join(', ')}]` : ''}`);
    for (const artifact of child.evidence.artifacts) lines.push(`artifact: ${artifact.kind} ${artifact.path}`);
    if (child.evidence.commands.length) lines.push('', 'commands:', ...child.evidence.commands.map((cmd) => `$ ${cmd}`));
    if (child.evidence.unresolved.length) lines.push('', 'unresolved:', ...child.evidence.unresolved.map((item) => `- ${item}`));
  } else if (child.error) {
    lines.push(`Error: ${child.error}`);
  } else {
    lines.push('(running; refresh for latest activity)');
  }
  lines.push(...runtimeTranscriptLines(child.runtimeRunId));
  return lines.map((line) => sanitizeRenderedChildContent(line));
}

function renderDelegatePanel(lines: string[], width: number, theme: Theme): string[] {
  const container = new Container();
  container.addChild(new DynamicBorder((text: string) => theme.fg('accent', text)));
  container.addChild(new Text(lines.join('\n'), 1, 0));
  container.addChild(new DynamicBorder((text: string) => theme.fg('accent', text)));
  return container.render(width);
}

async function showRunPanel(ctx: ExtensionContext, initial?: DelegateRunSnapshot): Promise<void> {
  const currentSession = ctx.sessionManager.getSessionFile();
  const visibleRuns = () => queryRunsForBrowser(registry.list(), currentSession);
  if (ctx.mode !== 'tui') {
    const runs = visibleRuns().slice(0, 10);
    ctx.ui.notify(runs.length ? `Delegate runs: ${runs.map((run) => `${run.runId.slice(0, 8)} ${run.status}`).join(', ')}` : 'No delegate runs.', 'info');
    return;
  }
  await ctx.ui.custom((_tui, theme, _kb, done) => {
    let mode: 'list' | 'view' = initial ? 'view' : 'list';
    let selectedRun = initial;
    let selectedChild = initial?.children[0];
    let selectedIndex = 0;
    const renderList = (width: number) => {
      const runs = visibleRuns();
      if (selectedIndex >= runs.length) selectedIndex = Math.max(0, runs.length - 1);
      const lines = [theme.fg('accent', theme.bold('Delegate Runs')), ''];
      if (runs.length === 0) lines.push(theme.fg('muted', 'No delegate runs for this session yet.'));
      for (let i = 0; i < Math.min(runs.length, 20); i++) {
        const run = publicSnapshot(runs[i]!);
        const prefix = i === selectedIndex ? theme.fg('accent', '> ') : '  ';
        lines.push(prefix + truncateToWidth(`${run.runId.slice(0, 8)} ${runSummary(run)}`, Math.max(0, width - 2)));
      }
      lines.push('', theme.fg('dim', '↑↓ select • enter view • r refresh • esc close'));
      return lines.map((line) => truncateToWidth(line, width));
    };
    const renderView = (width: number) => {
      const run = selectedRun ? publicSnapshot(registry.resolve(selectedRun.runId)) : undefined;
      if (!run) return [theme.fg('error', 'Run not found')];
      selectedRun = run;
      selectedChild = selectChildForBrowser(run, selectedChild?.childId);
      const lines = [theme.fg('accent', theme.bold('Delegate Run Viewer (read-only)')), '', `${run.runId} ${runSummary(run)}`, ''];
      for (const child of run.children) {
        const marker = child.childId === selectedChild?.childId ? '> ' : '  ';
        lines.push(`${marker}${child.status} ${sanitizeRenderedChildContent(child.label || child.taskId, 80)}`);
      }
      lines.push('', ...childViewLines(run, selectedChild ?? run.children[0]!));
      lines.push('', theme.fg('dim', '←/b back • ↑↓ child • r refresh • esc close'));
      return lines.flatMap((line) => String(line).split('\n')).map((line) => truncateToWidth(line, width));
    };
    return {
      render: (width: number) => {
        const lines = mode === 'list' ? renderList(width - 2) : renderView(width - 2);
        return renderDelegatePanel(lines, width, theme);
      },
      invalidate: () => undefined,
      handleInput: (data: string) => {
        const runs = visibleRuns();
        if (matchesKey(data, Key.escape)) return done(undefined);
        if (matchesKey(data, 'r')) return _tui.requestRender();
        if (mode === 'list') {
          if (matchesKey(data, Key.down)) selectedIndex = Math.min(runs.length - 1, selectedIndex + 1);
          else if (matchesKey(data, Key.up)) selectedIndex = Math.max(0, selectedIndex - 1);
          else if (matchesKey(data, Key.enter) && runs[selectedIndex]) { selectedRun = runs[selectedIndex]; selectedChild = selectedRun.children[0]; mode = 'view'; }
        } else {
          if (matchesKey(data, Key.left) || matchesKey(data, 'b')) mode = 'list';
          else if (selectedRun) {
            const run = registry.resolve(selectedRun.runId);
            const index = Math.max(0, run.children.findIndex((child) => child.childId === selectedChild?.childId));
            if (matchesKey(data, Key.down)) selectedChild = run.children[Math.min(run.children.length - 1, index + 1)];
            else if (matchesKey(data, Key.up)) selectedChild = run.children[Math.max(0, index - 1)];
          }
        }
        _tui.requestRender();
      },
    };
  });
}

async function startRun(
  intent: string,
  execution: 'foreground' | 'background' | undefined,
  tasks: DelegateTask[],
  sharedBudget: SharedBudgetRequest | undefined,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  update?: (snapshot: DelegateRunSnapshot) => void,
): Promise<DelegateRunSnapshot> {
  const admission = admit({ intent, execution, tasks }, {
    ...DEFAULT_PARENT_GRANT,
    timeoutMs: delegateConfig.timeoutMs,
    maxTokens: delegateConfig.maxTokens,
    maxCostUsd: delegateConfig.maxCostUsd,
  });
  const children: ChildSnapshot[] = admission.tasks.map((task) => ({
    childId: `${task.id}-${Math.random().toString(36).slice(2, 8)}`,
    taskId: task.id,
    label: task.label,
    status: 'queued',
    grant: task.grant,
    admissionReceipt: task.admissionReceipt,
  }));
  const ownerSession = ctx.sessionManager.getSessionFile();
  for (let index = 0; index < children.length; index++) children[index]!.tokenAccounting = admission.tasks[index]!.tokenAccounting ?? delegateConfig.tokenAccounting;
  const normalizedBudget = normalizeSharedBudget(sharedBudget ?? { maxTotalTokens: delegateConfig.maxTotalTokens, maxTotalCostUsd: delegateConfig.maxTotalCostUsd });
  if (normalizedBudget) normalizedBudget.tokenAccounting = delegateConfig.tokenAccounting;
  const run = registry.create(admission.intent, admission.execution, children, ownerSession, normalizedBudget);
  appendRunEvent(run, {
    at: admission.admissionReceipt.at,
    type: 'admission.accepted',
    actor: 'parent',
    message: 'Delegation admission accepted.',
    data: { receiptId: admission.admissionReceipt.receiptId, childCount: children.length, changes: admission.admissionReceipt.changes.length },
  });
  for (const child of children) appendRunEvent(run, {
    type: 'queue.entered',
    actor: 'parent',
    childId: child.childId,
    data: { taskId: child.taskId, receiptId: child.admissionReceipt?.receiptId },
  });
  let sharedBudgetReason: string | undefined;
  let sharedBudgetCause: SettlementCause | undefined;
  const emit = () => {
    update?.(publicSnapshot(run));
    publishDelegateState(run.ownerSession);
  };
  const exhaustSharedBudget = (reason: string, cause?: SettlementCause) => {
    if (sharedBudgetReason !== undefined) return;
    sharedBudgetReason = reason;
    sharedBudgetCause = cause;
    const lineage = cause ? abortLineage(children, cause) : undefined;
    if (run.budget) {
      run.budget.exhausted = true;
      run.budget.reason = reason;
      if (cause) run.budget.settlementCause = cause;
    }
    appendRunEvent(run, {
      type: 'budget.exhausted',
      actor: 'runtime',
      reasonCode: cause?.reasonCode ?? 'delegate.budget.shared_exhausted',
      message: reason,
      data: { affectedChildren: lineage?.affectedChildren.map((child) => child.childId) ?? children.filter((child) => child.status === 'queued' || child.status === 'running').map((child) => child.childId), cause },
    });
    for (const child of children) {
      if (child.status !== 'queued' && child.status !== 'running') continue;
      child.status = 'partial';
      child.error = reason;
      if (cause) child.settlementCause = cause;
      child.evidence = lineage?.partialEvidence ?? partialBudgetEvidence(reason, cause, children);
      controllers.get(child.childId)?.controller.abort();
    }
    refreshRunUsage(run);
    registry.settle(run);
    emit();
  };
  const checkSharedBudget = () => {
    refreshRunUsage(run);
    const reason = sharedBudgetExhaustion(run);
    const cause = sharedBudgetCauseFromUsage({ usage: run.usage, maxTotalTokens: run.budget?.maxTotalTokens, maxTotalCostUsd: run.budget?.maxTotalCostUsd, reason, accountedTokens: run.usage ? runAccountedTokens(run) : undefined });
    if (reason) exhaustSharedBudget(reason, cause);
  };
  emit();

  const foregroundSignalCleanups: Array<() => void> = [];
  const completions = admission.tasks.map((task, index) => {
    const child = children[index]!;
    const controller = new AbortController();
    controllers.set(child.childId, { controller, ownerSession });
    const abort = () => controller.abort();
    if (admission.execution === 'foreground') {
      if (signal?.aborted) abort();
      else if (signal) {
        signal.addEventListener('abort', abort, { once: true });
        foregroundSignalCleanups.push(() => signal.removeEventListener('abort', abort));
      }
    }
    const emittedThresholds = new Set<string>();
    const maybeEmitChildThresholds = () => {
      const usage = child.usage;
      const thresholds = task.softBudgetThresholds ?? delegateConfig.softBudgetThresholds;
      if (!usage || !thresholds?.length) return;
      const tokenUsed = accountedTokens(usage, child.tokenAccounting ?? delegateConfig.tokenAccounting);
      const tokenRatio = task.grant.maxTokens > 0 ? tokenUsed / task.grant.maxTokens : 0;
      const costRatio = task.grant.maxCostUsd > 0 && typeof usage.cost === 'number' ? usage.cost / task.grant.maxCostUsd : 0;
      for (const raw of thresholds) {
        const threshold = raw > 1 ? raw / 100 : raw;
        if (!Number.isFinite(threshold) || threshold <= 0) continue;
        if (tokenRatio >= threshold && !emittedThresholds.has(`token:${threshold}`)) {
          emittedThresholds.add(`token:${threshold}`);
          appendRunEvent(run, { type: 'budget.threshold', actor: 'runtime', childId: child.childId, reasonCode: 'delegate.budget.child_exhausted', message: `Child token budget crossed ${(threshold * 100).toFixed(0)}%.`, data: { kind: 'tokens', threshold, used: tokenUsed, providerTotal: usage.totalTokens, accounting: child.tokenAccounting, budget: task.grant.maxTokens } });
        }
        if (costRatio >= threshold && !emittedThresholds.has(`cost:${threshold}`)) {
          emittedThresholds.add(`cost:${threshold}`);
          appendRunEvent(run, { type: 'budget.threshold', actor: 'runtime', childId: child.childId, reasonCode: 'delegate.budget.child_exhausted', message: `Child cost budget crossed ${(threshold * 100).toFixed(0)}%.`, data: { kind: 'cost', threshold, used: usage.cost, budget: task.grant.maxCostUsd } });
        }
      }
    };
    const spawned = runtime.spawnDetached({
      prompt: task.task,
      agent: task.label,
      model: task.model ?? resolveModelPolicy(task.modelPolicy ?? delegateConfig.modelPolicy, delegateConfig.modelPolicies),
      systemPrompt: childDoctrine(task, run.budget),
      tools: task.grant.tools,
      safeSearch: task.grant.mutation === 'none' || task.grant.mutation === 'patch',
      outputSchema: EvidenceSchema,
      cwd: ctx.cwd,
      timeoutMs: task.grant.timeoutMs,
      maxTokens: task.grant.maxTokens,
      maxCostUsd: task.grant.maxCostUsd,
      tokenAccounting: task.tokenAccounting ?? delegateConfig.tokenAccounting,
      budgetThresholds: task.softBudgetThresholds ?? delegateConfig.softBudgetThresholds,
      worktree: task.grant.worktree,
      readRoots: task.grant.readRoots,
      searchRoots: task.grant.searchRoots,
      allowedPaths: task.grant.allowedPaths,
      signal: controller.signal,
      onTelemetry: (telemetry) => {
        child.turns = telemetry.turns;
        child.toolCalls = telemetry.toolCalls;
        child.lastActivityAt = telemetry.lastActivity;
        child.usage = normalizeUsage(telemetry.usage);
        maybeEmitChildThresholds();
      },
      onUsage: (usage) => {
        child.usage = normalizeUsage(usage);
        maybeEmitChildThresholds();
        checkSharedBudget();
        registry.touch(run);
        emit();
      },
      ownerSession,
      parentSession: ownerSession,
    });
    child.runtimeRunId = spawned.runId;
    appendRunEvent(run, {
      type: 'child.started',
      actor: 'runtime',
      childId: child.childId,
      data: { runtimeRunId: spawned.runId, taskId: child.taskId, worktree: task.grant.worktree },
    });
    registry.touch(run);
    emit();
    return spawned.done.then((spawnResult) => {
      controllers.delete(child.childId);
      signal?.removeEventListener('abort', abort);
      child.usage = normalizeUsage(spawnResult.usage);
      if (sharedBudgetReason && child.error === sharedBudgetReason) {
        child.status = 'partial';
        child.evidence ??= partialBudgetEvidence(sharedBudgetReason);
        attachPatch(child.evidence, spawned.runId);
        refreshRunUsage(run);
        registry.settle(run);
        emit();
        return;
      }
      if (spawnResult.ok) {
        child.evidence = normalizeEvidence(spawnResult.data, spawnResult.text);
        child.status = child.evidence.status === 'complete' ? 'completed' : child.evidence.status;
        attachPatch(child.evidence, spawned.runId);
        attachDiagnostics(child, task, ctx.cwd);
      } else {
        const budget = /^(Token budget|Cost budget|Timed out)/.test(spawnResult.error);
        child.status = budget ? 'partial' : spawnResult.kind === 'aborted' ? 'cancelled' : 'failed';
        child.error = spawnResult.error;
        child.evidence = normalizeEvidence(undefined, spawnResult.text || spawnResult.error);
        child.evidence.status = budget || spawnResult.kind === 'aborted' ? 'partial' : 'failed';
        if (budget) child.evidence.unresolved.push('Budget exhausted. Resume from the quarantined worktree/patch or split the task; increase maxTokens/maxCostUsd/timeoutMs or split the task.');
        attachPatch(child.evidence, spawned.runId);
        attachDiagnostics(child, task, ctx.cwd);
      }
      checkSharedBudget();
      registry.settle(run);
      emit();
    }).catch((error) => {
      controllers.delete(child.childId);
      signal?.removeEventListener('abort', abort);
      child.status = 'failed';
      child.error = error instanceof Error ? error.message : String(error);
      child.evidence = normalizeEvidence(undefined, child.error);
      child.evidence.status = 'failed';
      attachDiagnostics(child, task, ctx.cwd);
      refreshRunUsage(run);
      registry.settle(run);
      emit();
    });
  });

  const reconcile = setInterval(() => {
    if (reconcileRuntimeRecords(run)) registry.touch(run);
    checkSharedBudget();
    emit();
  }, 250);
  const all = Promise.all(completions).finally(() => clearInterval(reconcile));
  if (admission.execution === 'foreground') {
    let resolveDetach!: () => void;
    const detached = new Promise<void>((resolve) => { resolveDetach = resolve; });
    const control = {
      run,
      ownerSession,
      createdAt: run.createdAt,
      detach: () => {
        if (run.execution !== 'foreground' || run.status !== 'running') return;
        run.execution = 'background';
        for (const cleanup of foregroundSignalCleanups.splice(0)) cleanup();
        registry.touch(run);
        emit();
        resolveDetach();
      },
    };
    foregroundControls.set(run.runId, control);
    const outcome = await Promise.race([all.then(() => 'settled' as const), detached.then(() => 'detached' as const)]);
    foregroundControls.delete(run.runId);
    if (outcome === 'detached') void all.catch(() => undefined);
  } else {
    void all.catch(() => undefined);
  }
  return run;
}

export default function delegateExtension(pi: ExtensionAPI) {
  sweepRunArtifactsOnce(ARTIFACTS_ROOT);
  const footerCoordinator = createDelegateFooterCoordinator(pi.events, () => registry.list());
  publishDelegateState = footerCoordinator.publish;
  pi.on('session_start', (_event, ctx) => {
    const activeOwnerSession = ctx.sessionManager.getSessionFile();
    footerCoordinator.setActiveOwnerSession(activeOwnerSession);
    publishDelegateState(activeOwnerSession, true);
  });
  pi.on('session_shutdown', (_event, ctx) => {
    const ownerSession = ctx.sessionManager.getSessionFile();
    for (const [childId, entry] of controllers) {
      if (!entry.ownerSession || (ownerSession !== undefined && entry.ownerSession === ownerSession)) {
        entry.controller.abort();
        controllers.delete(childId);
      }
    }
  });

  if (REGISTERED_DETACH_SHORTCUT) pi.registerShortcut(REGISTERED_DETACH_SHORTCUT as KeyId, {
    description: 'Move active delegation to the background',
    handler: async (ctx) => {
      const ownerSession = ctx.sessionManager.getSessionFile();
      const control = latestForegroundControlForOwner([...foregroundControls.values()], ownerSession);
      if (!control) {
        ctx.ui.notify('No active delegation to move to the background.', 'info');
        return;
      }
      control.detach();
      ctx.ui.notify(`Delegation ${control.run.runId.slice(0, 8)} is continuing in the background.`, 'info');
    },
  });

  pi.registerCommand('delegate', {
    description: 'Delegate a prompt, browse agents, or edit delegate settings',
    handler: async (args, ctx) => {
      const parsed = parseDelegateCommandArgs(args);
      if (parsed.mode === 'settings') {
        await showSettingsPanel(ctx);
        return;
      }
      if (parsed.mode === 'browser') {
        await showRunPanel(ctx);
        return;
      }
      const prompt = parsed.prompt!;
      const run = await startRun(
        prompt,
        'background',
        [{
          id: 'command-task',
          label: short(prompt, 64),
          task: prompt,
          rationale: 'Explicitly forced by the user through /delegate.',
          capabilities: { mutation: 'worktree' },
        }],
        undefined,
        undefined,
        ctx,
      );
      ctx.ui.notify(`Delegated as run ${run.runId.slice(0, 8)}.`, 'info');
      await showRunPanel(ctx, run);
    },
  });

  pi.registerTool({
    name: 'delegate',
    label: 'Delegate Work',
    description: [
      'Create bounded child agents for explicit user-requested delegation or independent substantive work.',
      'If the user explicitly asks for agents, workers, subagents, fan-out, or parallel execution, use this tool unless unsafe or impossible.',
      'Otherwise delegate only parallel context-heavy research, independent review, or independent implementation; do a single known lookup, edit, or command inline.',
      'Children return typed evidence packets. Concurrent writers should use isolated worktrees. Shared mutation is limited to one foreground child.',
      'Use action=status/result/cancel with the returned run id for background work.',
    ].join(' '),
    promptSnippet: 'Delegate independent work to bounded child agents with typed evidence',
    promptGuidelines: [
      `Honor explicit child/worker/subagent/fan-out requests with delegate (max ${MAX_DELEGATE_TASKS}) unless unsafe or impossible; explain any reduction or refusal.`,
      'Without an explicit request, delegate only independent substantive work that benefits from separate context or parallelism; keep one known lookup, edit, or command inline.',
      'Give every child a focused self-contained task, rationale, expected evidence, and non-goals when useful.',
      'Use mutation=worktree for parallel writers; shared mutation permits exactly one foreground task.',
      'Use background execution for long-running work; do not poll continuously.',
      'Do not invent turn or tool-call budgets. Control expensive work with timeoutMs, maxTokens, and maxCostUsd.',
    ],
    parameters: DelegateToolParametersSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        if (params.action === 'start') {
          const run = await startRun(
            params.intent ?? '',
            params.execution,
            (params.tasks ?? []) as DelegateTask[],
            {
              ...((params.sharedBudget ?? {}) as SharedBudgetRequest),
              ...(params.maxTotalTokens !== undefined ? { maxTotalTokens: params.maxTotalTokens as number } : {}),
              ...(params.maxTotalCostUsd !== undefined ? { maxTotalCostUsd: params.maxTotalCostUsd as number } : {}),
            },
            signal,
            ctx,
            (snapshot) => _onUpdate?.({
              content: [{ type: 'text', text: `Delegating ${snapshot.children.filter((child) => child.status !== 'running' && child.status !== 'queued').length}/${snapshot.children.length}` }],
              details: { ...snapshot, action: 'start' } satisfies RenderDetails,
            }),
          );
          const message = run.execution === 'background'
            ? `Delegation admitted: ${run.runId} (${run.children.length} children). Use delegate action=status or result.`
            : JSON.stringify(publicSnapshot(run), null, 2);
          return result(message, publicSnapshot(run));
        }
        if (!params.runId) return result('runId is required');
        const run = registry.resolve(params.runId);
        const currentSession = ctx.sessionManager.getSessionFile();
        if (run.ownerSession && (!currentSession || run.ownerSession !== currentSession)) {
          return result('Delegation run belongs to another session.');
        }
        if (params.action === 'steer') {
          const requestId = params.requestId ?? `steer-${Date.now().toString(36)}`;
          const validation = validateSteeringRequest({
            schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
            requestId,
            childId: params.childId,
            message: params.message,
            narrow: params.narrow,
            reason: params.reason,
          }, { children: run.children });
          if (!validation.ok) {
            registry.appendSteeringEvent(run, steeringEvent({
              requestId,
              childId: params.childId ?? 'unknown',
              type: 'refused',
              reasonCode: validation.reasonCode,
              messagePreview: validation.message,
              receipt: validation.receipt,
            }));
            return result(`Steering refused: ${validation.message}`, publicSnapshot(run));
          }
          if (validation.request.narrow) {
            registry.appendSteeringEvent(run, steeringEvent({
              requestId,
              childId: validation.child.childId,
              type: 'refused',
              reasonCode: 'delegate.capability.tools_narrowed',
              messagePreview: 'Live capability narrowing is not yet mechanically supported by the child runtime.',
              receipt: validation.receipt,
            }));
            return result('Steering refused: live capability narrowing is not yet mechanically supported; no grant was changed.', publicSnapshot(run));
          }
          if (!validation.child.runtimeRunId || !validation.request.message) {
            registry.appendSteeringEvent(run, steeringEvent({
              requestId,
              childId: validation.child.childId,
              type: 'not-delivered',
              messagePreview: 'Child runtime is not available for steering.',
              receipt: validation.receipt,
            }));
            return result('Steering was not delivered: child runtime is unavailable.', publicSnapshot(run));
          }
          registry.appendSteeringEvent(run, steeringEvent({
            requestId,
            childId: validation.child.childId,
            type: 'requested',
            messagePreview: validation.request.message,
            receipt: validation.receipt,
          }));
          const delivered = await runtime.steer(validation.child.runtimeRunId, validation.request.message);
          registry.appendSteeringEvent(run, steeringEvent({
            requestId,
            childId: validation.child.childId,
            type: delivered.ok ? 'delivered' : 'not-delivered',
            messagePreview: delivered.ok ? 'Steering delivered.' : delivered.message,
            receipt: validation.receipt,
          }));
          publishDelegateState(run.ownerSession);
          return result(delivered.ok ? `Steering delivered to ${validation.child.childId}.` : `Steering was not delivered: ${delivered.message}`, publicSnapshot(run));
        }
        if (params.action === 'cancel') {
          const selected = params.childId ? run.children.filter((child) => child.childId === params.childId) : run.children;
          if (selected.length === 0) return result(`child not found: ${params.childId}`);
          const targets = selected.filter((child) => (child.status === 'running' || child.status === 'queued') && controllers.has(child.childId));
          if (targets.length === 0) return result('No selected children are still cancellable.', publicSnapshot(run));
          for (const child of targets) {
            child.status = 'cancelled';
            child.error = 'Cancellation requested.';
            controllers.get(child.childId)!.controller.abort();
          }
          registry.settle(run);
          publishDelegateState(run.ownerSession);
          return result(`Cancellation requested for ${targets.length} child${targets.length === 1 ? '' : 'ren'}.`, publicSnapshot(run));
        }
        const snapshot = publicSnapshot(run);
        if (params.action === 'result' && run.status === 'running') {
          return result(`Delegation ${run.runId} is still running.`, snapshot);
        }
        return result(JSON.stringify(snapshot, null, 2), snapshot);
      } catch (error) {
        return result(`Delegate error: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    renderCall(args, theme, ctx) {
      const action = typeof args?.action === 'string' ? args.action : 'start';
      const count = Array.isArray(args?.tasks) ? args.tasks.length : 0;
      const running = ctx?.isPartial && action === 'start';
      const frame = ((ctx?.state.spinnerFrame as number | undefined) ?? 0) + (running ? 1 : 0);
      if (ctx?.state) ctx.state.spinnerFrame = frame;
      const icon = running ? theme.fg('muted', SPINNER[frame % SPINNER.length]!) : theme.fg('success', '✓');
      const suffix = action === 'start' ? `${count} child${count === 1 ? '' : 'ren'}` : action;
      return textComponent(ctx?.lastComponent, `${icon} ${theme.fg('toolTitle', theme.bold('Delegate'))} ${theme.fg('dim', suffix)}`);
    },

    renderResult(toolResult, options, theme, ctx) {
      const details = toolResult.details as RenderDetails | undefined;
      if (!details?.children) {
        const item = toolResult.content[0];
        return textComponent(ctx?.lastComponent, item?.type === 'text' ? item.text : '(no output)');
      }
      const frame = (ctx?.state.spinnerFrame as number | undefined) ?? 0;
      const body = renderResultBody(details, options, theme, frame, {
        collapsedView: delegateConfig.collapsedView,
        detachShortcut: REGISTERED_DETACH_SHORTCUT,
        keyHint: keyHint('app.tools.expand', 'evidence'),
        diagnosticsRenderer: renderPostRunDiagnostics,
      });
      return textComponent(ctx?.lastComponent, body);
    },
  });
}
