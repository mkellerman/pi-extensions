import { Key, matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable } from '@earendil-works/pi-tui';
import type { Theme } from '@earendil-works/pi-coding-agent';

export interface AgentStatusCounts {
  total: number;
  running: number;
  idle: number;
  inactive: number;
}

/** Focusable footer tray matching Prime Agent's agents summary. */
export class AgentsStatusline implements Component, Focusable {
  focused = false;
  private counts: AgentStatusCounts = { total: 0, running: 0, idle: 0, inactive: 0 };

  constructor(
    private readonly theme: Theme,
    private readonly getCounts: () => AgentStatusCounts,
    private readonly onOpen: () => void,
    private readonly onBack: () => void,
  ) {}

  refresh(): void {
    this.counts = this.getCounts();
  }

  isSelectable(): boolean {
    return this.counts.total > 0;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.right)) {
      if (this.isSelectable()) this.onOpen();
      return;
    }
    if (matchesKey(data, Key.left) || matchesKey(data, Key.escape) || matchesKey(data, Key.up)) {
      this.onBack();
    }
  }

  render(width: number): string[] {
    if (this.counts.total === 0 || width < 2) return [];
    const inner = Math.max(1, width - 2);
    const title = this.theme.fg('accent', this.theme.bold('agents'));
    const top = truncateToWidth(
      `${this.theme.fg('border', '╭─ ')}${title}${this.theme.fg('border', ` ${'─'.repeat(Math.max(0, inner - 9))}╮`)}`,
      width,
      '…',
    );
    const counts =
      this.theme.fg('success', `● ${this.counts.running} running`) +
      '   ' +
      this.theme.fg('warning', `◐ ${this.counts.idle} idle`) +
      '   ' +
      this.theme.fg('dim', `○ ${this.counts.inactive} inactive`);
    const hint = this.focused ? this.theme.fg('dim', 'Enter open · Left back') : '';
    const gap = Math.max(1, inner - visibleWidth(counts) - visibleWidth(hint) - 2);
    const body = truncateToWidth(` ${counts}${' '.repeat(gap)}${hint} `, inner, '…');
    const padded = body + ' '.repeat(Math.max(0, inner - visibleWidth(body)));
    const content = this.focused ? this.theme.bg('selectedBg', padded) : padded;
    return [top, `${this.theme.fg('border', '│')}${content}${this.theme.fg('border', '│')}`, this.theme.fg('border', `╰${'─'.repeat(inner)}╯`)];
  }

  invalidate(): void {}
}
