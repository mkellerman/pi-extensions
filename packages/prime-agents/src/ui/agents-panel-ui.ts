import type { Theme } from '@earendil-works/pi-coding-agent';
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type TUI,
} from '@earendil-works/pi-tui';
import type { RunArtifact } from '../runtime/subagents.js';
import { AgentsPanelModel, type AgentPanelRow } from './agents-panel.js';

const isActive = (run: RunArtifact) => run.status === 'running' || run.status === 'queued';
const short = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
};

function age(run: RunArtifact): string {
  const seconds = Math.max(0, Math.round((Date.now() - (run.endedAt ?? run.startedAt)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export class AgentsPanelOverlay implements Component, Focusable {
  focused = true;
  private readonly model: AgentsPanelModel;
  private readonly timer: ReturnType<typeof setInterval>;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private composing = false;
  private draft = '';
  private searchCursor = 0;

  constructor(
    runs: readonly RunArtifact[],
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly refreshRuns: () => RunArtifact[],
    private readonly close: () => void,
    private readonly cancelLocal: (runId: string) => boolean,
    private readonly deleteRun: (run: RunArtifact) => Promise<void>,
    private readonly sendMessage: (run: RunArtifact, body: string) => Promise<void>,
    private readonly openSession: (run: RunArtifact) => Promise<void>,
  ) {
    this.model = new AgentsPanelModel(runs);
    this.timer = setInterval(() => {
      this.model.refresh(this.refreshRuns());
      this.invalidate();
      this.tui.requestRender();
    }, 1000);
  }

  stop(): void { clearInterval(this.timer); }
  private dismiss(): void { this.stop(); this.close(); }
  private repaint(): void { this.invalidate(); this.tui.requestRender(); }

  handleInput(data: string): void {
    if (this.composing) {
      if (matchesKey(data, Key.escape)) {
        this.composing = false;
        this.draft = '';
      } else if (matchesKey(data, Key.enter)) {
        const run = this.model.detailRun ?? this.model.selectedRun;
        const body = this.draft.trim();
        this.composing = false;
        this.draft = '';
        if (run && body) void this.sendMessage(run, body);
      } else if (matchesKey(data, Key.backspace)) {
        this.draft = this.draft.slice(0, -1);
      } else if (!data.includes('\u001b')) {
        this.draft += data;
      }
      this.repaint();
      return;
    }

    if (this.model.isDetail) {
      if (matchesKey(data, Key.left) || matchesKey(data, Key.escape)) this.model.back();
      else if (matchesKey(data, Key.enter) || matchesKey(data, Key.right)) {
        const run = this.model.detailRun;
        if (run?.sessionFile) void this.openSession(run);
      } else if (matchesKey(data, 'm')) this.composing = true;
      else if (matchesKey(data, 'c')) {
        const run = this.model.detailRun;
        if (run && isActive(run)) this.cancelLocal(run.runId);
      } else if (matchesKey(data, Key.ctrl('x')) || matchesKey(data, 'd')) {
        const run = this.model.detailRun;
        if (run && !isActive(run)) void this.deleteRun(run);
      } else return;
      this.repaint();
      return;
    }

    const query = this.model.searchQuery;
    if (matchesKey(data, Key.up)) this.model.move(-1);
    else if (matchesKey(data, Key.down)) this.model.move(1);
    else if (matchesKey(data, Key.right)) {
      if (query.length > 0 && this.searchCursor < query.length) this.searchCursor++;
      else if (query.length === 0 && !this.model.toggleExpanded()) this.model.openDetail();
    } else if (matchesKey(data, Key.left)) {
      if (query.length > 0) this.searchCursor = Math.max(0, this.searchCursor - 1);
      else if (!this.model.collapseSelected()) this.dismiss();
    } else if (matchesKey(data, Key.enter)) {
      const run = this.model.selectedRun;
      if (run?.sessionFile) void this.openSession(run);
      else this.model.openDetail();
    } else if (matchesKey(data, Key.ctrl('o'))) this.model.toggleProgram();
    else if (matchesKey(data, Key.escape)) {
      if (query.length > 0) {
        this.model.setQuery('');
        this.searchCursor = 0;
      } else this.dismiss();
    } else if (matchesKey(data, Key.backspace)) {
      if (this.searchCursor > 0) {
        this.model.setQuery(query.slice(0, this.searchCursor - 1) + query.slice(this.searchCursor));
        this.searchCursor--;
      }
    } else if (!data.includes('\u001b')) {
      this.model.setQuery(query.slice(0, this.searchCursor) + data + query.slice(this.searchCursor));
      this.searchCursor += data.length;
    } else return;
    this.repaint();
  }

  private icon(run: RunArtifact, collapsedWithActiveChildren = false): string {
    if (collapsedWithActiveChildren) return this.theme.fg('accent', '◈');
    if (isActive(run)) return this.theme.fg('accent', '●');
    if (run.status === 'completed') return this.theme.fg('success', '✓');
    return this.theme.fg('dim', '×');
  }

  private pad(left: string, right: string, width: number): string {
    const available = Math.max(1, width - visibleWidth(right) - 1);
    const clipped = truncateToWidth(left, available, '…');
    return `${clipped}${' '.repeat(Math.max(1, width - visibleWidth(clipped) - visibleWidth(right)))}${right}`;
  }

  private selected(line: string, selected: boolean, width: number): string {
    const padded = line + ' '.repeat(Math.max(0, width - visibleWidth(line)));
    return selected ? this.theme.bg('selectedBg', this.theme.fg('text', padded)) : padded;
  }

  private renderAgent(row: AgentPanelRow, width: number): string {
    const run = row.run!;
    const selected = this.model.selectedRun?.runId === run.runId;
    const collapsedActive = !!row.childCount && !row.expanded && !!row.activeChildCount;
    const indent = '  '.repeat(row.depth);
    const child = row.depth > 0;
    const title = child
      ? `${run.agent ?? run.namespace}${run.model ? ` · ${run.model}` : ''}`
      : (run.promptPreview || run.agent || run.namespace);
    const messageCount = run.transcript?.length ?? 0;
    const right = row.group === 'Inactive' ? `${messageCount} · ${age(run)}` : age(run);
    const line = this.pad(`${indent}${this.icon(run, collapsedActive)} ${short(title, 160)}`, this.theme.fg('dim', right), width);
    return this.selected(line, selected, width);
  }

  private renderRow(row: AgentPanelRow, width: number): string[] {
    if (row.kind === 'group') return [this.theme.bold(row.group)];
    if (row.kind === 'empty') return [row.key.startsWith('spacer:') ? '' : this.theme.fg('dim', '  No agents')];
    if (row.kind === 'agent') return [this.renderAgent(row, width)];
    if (row.kind === 'program') {
      const indent = '  '.repeat(row.depth);
      return wrapTextWithAnsi(`${indent}${this.theme.fg('dim', row.run?.program ?? row.run?.promptPreview ?? '(program unavailable)')}`, width);
    }
    const indent = '  '.repeat(row.depth);
    const count = row.childCount ?? 0;
    const active = row.activeChildCount ?? 0;
    const noun = count === 1 ? 'subagent' : 'subagents';
    const summary = active > 0 && !row.expanded ? `${active} ${active === 1 ? 'subagent' : 'subagents'} running` : `${count} ${noun}`;
    return [`${indent}${this.theme.fg('dim', `${row.expanded ? '▾' : '▸'} ${summary} · Ctrl+O show program`)}`];
  }

  private detailLines(run: RunArtifact, width: number): string[] {
    const lines = [
      this.pad(`${this.icon(run)} ${this.theme.bold(run.agent ?? run.namespace)}`, this.theme.fg('dim', age(run)), width),
      truncateToWidth(this.theme.fg('muted', `${run.status}${run.model ? ` · ${run.model}` : ''} · ${run.runId.slice(0, 8)}`), width, '…'),
    ];
    if (run.taskGroupLabel) lines.push(this.theme.fg('dim', `group: ${run.taskGroupLabel}`));
    if (run.queueDurationMs !== undefined || run.executionDurationMs !== undefined) {
      const timing = [
        run.queueDurationMs !== undefined ? `queued ${Math.round(run.queueDurationMs)}ms` : undefined,
        run.executionDurationMs !== undefined ? `exec ${Math.round(run.executionDurationMs)}ms` : undefined,
      ].filter(Boolean).join(' · ');
      lines.push(this.theme.fg('dim', timing));
    }
    if (run.promptPreview) lines.push(...wrapTextWithAnsi(run.promptPreview, width));
    lines.push('');
    if (run.error) lines.push(...wrapTextWithAnsi(this.theme.fg('error', `error: ${run.error}`), width));
    const output = run.output?.trim();
    if (output) for (const raw of output.split('\n')) lines.push(...wrapTextWithAnsi(raw, width));
    else lines.push(this.theme.fg('dim', isActive(run) ? '(running)' : '(no output recorded)'));
    lines.push('', this.theme.fg('dim', 'Left/Esc back · m message · c cancel · Ctrl+X delete finished run'));
    return lines;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const safeWidth = Math.max(20, width);
    const lines: string[] = [];
    const query = this.model.searchQuery;
    const queryWithCursor = query.length > 0
      ? `${query.slice(0, this.searchCursor)}▌${query.slice(this.searchCursor)}`
      : '';
    const prompt = this.composing
      ? `${this.theme.fg('accent', ' >   Message agent')} ${this.draft}▌`
      : queryWithCursor
        ? `${this.theme.fg('accent', ' >  ')} ${queryWithCursor}`
        : `${this.theme.fg('accent', ' >  ')} ${this.theme.fg('dim', ' Search sessions')}`;
    lines.push('', truncateToWidth(prompt, safeWidth, ''), '', '');

    const contentRows = Math.max(0, this.tui.terminal.rows - lines.length - 2);
    if (this.model.isDetail && this.model.detailRun) {
      lines.push(...this.detailLines(this.model.detailRun, safeWidth).slice(0, contentRows));
    } else {
      const rendered: Array<{ line: string; runId?: string }> = [];
      for (const row of this.model.rows) {
        for (const line of this.renderRow(row, safeWidth)) {
          rendered.push({ line, runId: row.kind === 'agent' ? row.run?.runId : undefined });
        }
      }
      const selectedId = this.model.selectedRun?.runId;
      const selectedLine = Math.max(0, rendered.findIndex((item) => item.runId === selectedId));
      const start = Math.max(0, Math.min(rendered.length - contentRows, selectedLine - Math.floor(contentRows / 2)));
      if (start > 0) lines.push(this.theme.fg('dim', '  ...'));
      const visibleRows = contentRows - (start > 0 ? 1 : 0) - (start + contentRows < rendered.length ? 1 : 0);
      lines.push(...rendered.slice(start, start + Math.max(1, visibleRows)).map((item) => item.line));
      if (start + Math.max(1, visibleRows) < rendered.length) lines.push(this.theme.fg('dim', '  ...'));
    }
    this.cachedWidth = width;
    const visible = lines.slice(0, Math.max(1, this.tui.terminal.rows));
    this.cachedLines = visible;
    return visible;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}
