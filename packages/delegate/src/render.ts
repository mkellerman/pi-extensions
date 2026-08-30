import { normalizeAdmissionReceipt, type AdmissionReceipt } from './admission-receipt.js';
import { sanitizeTerminalField } from './evidence.js';
import { normalizeRunEvents, type RunEvent } from './run-events.js';
import { composeSteeringState, renderSteeringEvent, renderSteeringSummary, steeringComposerSummary } from './steering-ui.js';
import type { SteeringComposerInput, SteeringComposerState } from './steering-ui.js';
import type { CollapsedViewConfig } from './config.js';
import type { ChildSnapshot, DelegateRunSnapshot } from './types.js';

export interface RenderTheme {
  fg(role: string, value: string): string;
  bold(value: string): string;
}

export const PLAIN_RENDER_THEME: RenderTheme = {
  fg: (_role, value) => value,
  bold: (value) => value,
};

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

type RenderDetails = DelegateRunSnapshot & { action?: string };

export function short(value: string, max = 54): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export function sanitizeRenderedChildContent(value: unknown, max = 16_000): string {
  return String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .slice(0, max);
}

function renderTime(value: number): string {
  return Number.isFinite(value) ? new Date(value).toISOString() : 'unknown time';
}

function renderReceiptChangeValue(value: unknown): string {
  if (value === undefined) return 'unset';
  if (typeof value === 'number' || typeof value === 'boolean') return sanitizeRenderedChildContent(value, 80);
  if (typeof value === 'string') return '[redacted string]';
  if (Array.isArray(value)) return `[redacted array:${value.length}]`;
  if (value && typeof value === 'object') return '[redacted object]';
  return '[redacted]';
}

export function renderAdmissionReceipt(receiptValue: unknown, theme: RenderTheme = PLAIN_RENDER_THEME): string[] {
  if (receiptValue === undefined || receiptValue === null) return [theme.fg('dim', 'admission · no receipt recorded')];
  const receipt: AdmissionReceipt | undefined = normalizeAdmissionReceipt(receiptValue);
  if (!receipt) return [theme.fg('warning', 'admission · corrupt or unsupported receipt')];
  const decisionRole = receipt.decision === 'accepted' ? 'success' : 'error';
  const header = [
    `admission · ${receipt.decision}`,
    receipt.taskId ? `task ${sanitizeRenderedChildContent(receipt.taskId, 80)}` : undefined,
    receipt.execution,
    renderTime(receipt.at),
    receipt.reasonDisplay,
  ].filter(Boolean).join(' · ');
  const lines = [theme.fg(decisionRole, header)];
  if (receipt.message) lines.push(theme.fg('dim', `  ${short(sanitizeRenderedChildContent(receipt.message, 500), 120)}`));
  if (receipt.requested?.taskCount !== undefined || receipt.admitted?.taskCount !== undefined) {
    lines.push(theme.fg('dim', `  taskCount ${receipt.requested?.taskCount ?? 'unknown'} → ${receipt.admitted?.taskCount ?? 'unknown'}`));
  }
  for (const change of receipt.changes.slice(0, 8)) {
    const field = sanitizeRenderedChildContent(change.field, 80);
    const before = renderReceiptChangeValue(change.requested);
    const after = renderReceiptChangeValue(change.admitted);
    const reason = change.reasonDisplay || change.reasonCode;
    lines.push(theme.fg('dim', `  ${field}: ${before} → ${after} · ${sanitizeRenderedChildContent(reason, 120)}`));
    if (change.message) lines.push(theme.fg('dim', `    ${short(sanitizeRenderedChildContent(change.message, 500), 120)}`));
  }
  if (receipt.changes.length > 8) lines.push(theme.fg('dim', `  ${receipt.changes.length - 8} more admission changes`));
  return lines;
}

export function renderSteeringComposer(input: SteeringComposerInput | SteeringComposerState, theme: RenderTheme = PLAIN_RENDER_THEME): string[] {
  const state = 'canSubmit' in input && typeof input.canSubmit === 'boolean'
    ? input as SteeringComposerState
    : composeSteeringState(input as SteeringComposerInput);
  const role = state.canSubmit ? (state.intent === 'narrow' ? 'warning' : 'accent') : 'dim';
  const line = renderSteeringSummary(steeringComposerSummary(state));
  return [theme.fg(role, line), ...(state.canSubmit ? [] : [theme.fg('dim', 'steering composer · select one active child and enter a message or narrowing')])];
}

export function renderSteeringTimeline(eventsValue: unknown, theme: RenderTheme = PLAIN_RENDER_THEME): string[] {
  if (eventsValue === undefined || eventsValue === null) return [theme.fg('dim', 'steering · no events recorded')];
  if (!Array.isArray(eventsValue)) return [theme.fg('warning', 'steering · corrupt event stream')];
  if (eventsValue.length === 0) return [theme.fg('dim', 'steering · no events recorded')];
  return eventsValue.slice(-32).map((event) => {
    const rendered = renderSteeringEvent(event);
    const role = rendered.includes('refused') || rendered.includes('not delivered') ? 'error'
      : rendered.includes('raced with completion') ? 'warning'
        : rendered.includes('narrow') ? 'warning'
          : rendered.includes('delivered') ? 'success'
            : 'dim';
    return theme.fg(role, rendered);
  });
}

export function renderProvenanceTimeline(eventsValue: unknown, theme: RenderTheme = PLAIN_RENDER_THEME): string[] {
  if (eventsValue === undefined || eventsValue === null) return [theme.fg('dim', 'provenance · no events recorded')];
  if (!Array.isArray(eventsValue)) return [theme.fg('warning', 'provenance · corrupt event stream')];
  if (eventsValue.length === 0) return [theme.fg('dim', 'provenance · no events recorded')];
  const events: RunEvent[] = normalizeRunEvents(eventsValue);
  const corruptCount = eventsValue.length - events.length;
  if (events.length === 0) return [theme.fg('warning', 'provenance · no readable events')];
  const lines = events.slice(-32).map((event) => {
    const parts = [
      `#${event.sequence}`,
      renderTime(event.at),
      sanitizeRenderedChildContent(event.type, 80),
      event.actor ? `actor ${sanitizeRenderedChildContent(event.actor, 64)}` : undefined,
      event.childId ? `child ${sanitizeRenderedChildContent(event.childId, 64)}` : undefined,
      event.reasonDisplay ? `reason ${sanitizeRenderedChildContent(event.reasonDisplay, 120)}${event.reasonKnown === false ? ' (unknown)' : ''}` : undefined,
      event.message ? short(sanitizeRenderedChildContent(event.message, 500), 120) : undefined,
    ].filter(Boolean);
    return theme.fg(event.reasonKnown === false ? 'warning' : 'dim', `provenance · ${parts.join(' · ')}`);
  });
  if (events.length > 32) lines.unshift(theme.fg('dim', `provenance · ${events.length - 32} earlier events omitted`));
  if (corruptCount > 0) lines.push(theme.fg('warning', `provenance · ${corruptCount} corrupt or unsupported events omitted`));
  return lines;
}

export function compactNumber(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}m`;
}

export function elapsed(value: number): string {
  if (value < 1_000) return `${value}ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.floor((value % 60_000) / 1_000);
  return `${minutes}m${seconds ? ` ${seconds}s` : ''}`;
}

export function collapsedRunMetrics(run: DelegateRunSnapshot, visible: CollapsedViewConfig): string[] {
  const parts: string[] = [];
  if (visible.elapsed && typeof run.elapsedMs === 'number') parts.push(elapsed(run.elapsedMs));
  if (visible.tokens && run.usage) {
    const limit = visible.budget && run.budget?.maxTotalTokens ? `/${compactNumber(run.budget.maxTotalTokens)}` : '';
    const tokens = run.budget?.accountedTokens ?? run.usage.inputTokens + run.usage.outputTokens;
    parts.push(`${compactNumber(tokens)}${limit} budget tokens${tokens !== run.usage.totalTokens ? ` (${compactNumber(run.usage.totalTokens)} provider)` : ''}`);
  }
  if (visible.cost && typeof run.usage?.cost === 'number') {
    const limit = visible.budget && run.budget?.maxTotalCostUsd ? `/$${run.budget.maxTotalCostUsd.toFixed(2)}` : '';
    parts.push(`$${run.usage.cost.toFixed(run.usage.cost < 0.1 ? 3 : 2)}${limit}`);
  }
  return parts;
}

export function expandedUsageLines(run: DelegateRunSnapshot, theme: RenderTheme = PLAIN_RENDER_THEME): string[] {
  if (!run.usage) return [];
  const usage = run.usage;
  const cache = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  const lines = [theme.fg('dim', ` usage · input ${compactNumber(usage.inputTokens)} · output ${compactNumber(usage.outputTokens)} · cache ${compactNumber(cache)} · total ${compactNumber(usage.totalTokens)}${typeof usage.cost === 'number' ? ` · $${usage.cost.toFixed(3)}` : ''}`)];
  if (run.budget) {
    const tokens = run.budget.tokenPercent === undefined ? '' : `${run.budget.tokenAccounting ?? 'input-output'} tokens ${run.budget.tokenPercent.toFixed(1)}% (${compactNumber(run.budget.accountedTokens ?? 0)} accounted)`;
    const cost = run.budget.costPercent === undefined ? '' : `cost ${run.budget.costPercent.toFixed(1)}%`;
    if (tokens || cost) lines.push(theme.fg('dim', ` budget · ${[tokens, cost].filter(Boolean).join(' · ')}`));
  }
  lines.push(theme.fg('dim', ` activity · ${run.turns ?? 0} turns · ${run.toolCalls ?? 0} tools${typeof run.elapsedMs === 'number' ? ` · ${elapsed(run.elapsedMs)}` : ''}`));
  return lines;
}

function childIcon(child: ChildSnapshot, theme: RenderTheme, frame: number): string {
  if (child.status === 'completed') return theme.fg('success', '✓');
  if (child.status === 'failed' || child.status === 'blocked' || child.status === 'cancelled') return theme.fg('error', '✗');
  if (child.status === 'partial') return theme.fg('warning', '◐');
  return theme.fg('muted', SPINNER[frame % SPINNER.length]!);
}

export function renderChildren(run: RenderDetails, theme: RenderTheme = PLAIN_RENDER_THEME, frame = 0, expanded = false, activityVisible = true, diagnosticsRenderer?: (diagnostics: NonNullable<ChildSnapshot['diagnostics']>) => string[]): string {
  const lines: string[] = [];
  for (const child of run.children) {
    const label = sanitizeTerminalField('label', child.label || child.taskId);
    const mutation = child.grant.mutation !== 'none' ? ` · ${child.grant.mutation}` : '';
    lines.push(`   ${childIcon(child, theme, frame)} ${theme.fg('accent', label)}${theme.fg('dim', mutation)}`);
    if (child.status === 'queued' || child.status === 'running') {
      const id = child.runtimeRunId ? ` · run ${child.runtimeRunId.slice(0, 8)}` : '';
      const activity = activityVisible
        ? ` · ${child.turns ?? 0} turns · ${child.toolCalls ?? 0} tools${child.lastActivityAt ? ` · active ${elapsed(Math.max(0, Date.now() - child.lastActivityAt))} ago` : ''}`
        : '';
      lines.push(`   ${theme.fg('dim', '└─')} ${theme.fg('dim', `${child.status === 'queued' ? 'queued' : 'working…'}${id}${activity}`)}`);
    } else if (child.evidence) {
      lines.push(`   ${theme.fg('dim', '└─')} ${theme.fg(child.status === 'completed' ? 'success' : 'error', child.evidence.status)}${theme.fg('dim', ` · ${short(child.evidence.summary)}`)}`);
      if (expanded) {
        for (const claim of child.evidence.claims.slice(0, 4)) lines.push(`      ${theme.fg('dim', '•')} ${short(claim.claim, 90)}`);
        for (const artifact of child.evidence.artifacts.slice(0, 4)) lines.push(`      ${theme.fg('muted', artifact.kind)} ${short(artifact.path, 80)}`);
        if (child.evidence.unresolved.length) lines.push(`      ${theme.fg('warning', `${child.evidence.unresolved.length} unresolved`)}`);
        if (child.diagnostics && diagnosticsRenderer) for (const diagnostic of diagnosticsRenderer(child.diagnostics).slice(0, 4)) lines.push(`      ${theme.fg('dim', diagnostic)}`);
      }
    } else {
      lines.push(`   ${theme.fg('dim', '└─')} ${theme.fg('error', short(sanitizeTerminalField('unresolved', child.error ?? child.status)))}`);
    }
  }
  return lines.join('\n');
}

export function renderResultBody(details: RenderDetails, options: { expanded?: boolean } | undefined, theme: RenderTheme, frame: number, config: { collapsedView: CollapsedViewConfig; detachShortcut?: string | null; keyHint?: string; diagnosticsRenderer?: (diagnostics: NonNullable<ChildSnapshot['diagnostics']>) => string[] }): string {
  const done = details.children.filter((child) => child.status !== 'running' && child.status !== 'queued').length;
  const metrics = collapsedRunMetrics(details, config.collapsedView);
  const summary = `${details.execution} · ${done}/${details.children.length} settled${metrics.length ? ` · ${metrics.join(' · ')}` : ''} · run ${details.runId.slice(0, 8)}`;
  let body = `\n${theme.fg('dim', summary)}\n${renderChildren(details, theme, frame, Boolean(options?.expanded), config.collapsedView.activity, config.diagnosticsRenderer)}`;
  if (!options?.expanded && details.execution === 'foreground' && done < details.children.length && config.detachShortcut) {
    body += `\n${theme.fg('dim', `${config.detachShortcut} move active delegation to the background`)}`;
  }
  if (options?.expanded) {
    const usageLines = expandedUsageLines(details, theme);
    if (usageLines.length) body += `\n${usageLines.join('\n')}`;
  } else if (done > 0 && config.keyHint) body += `\n${theme.fg('dim', config.keyHint)}`;
  return body;
}
