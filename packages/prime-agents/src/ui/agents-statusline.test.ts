import { describe, expect, it } from 'vitest';
import { AgentsStatusline, type AgentStatusCounts } from './agents-statusline.js';

const theme = {
  fg: (_name: string, text: string) => text,
  bold: (text: string) => text,
  bg: (_name: string, text: string) => text,
} as any;

describe('agents statusline', () => {
  it('renders running, idle, and inactive counts and opens on Enter', () => {
    const counts: AgentStatusCounts = { total: 4, running: 1, idle: 2, inactive: 1 };
    let opened = 0;
    const line = new AgentsStatusline(theme, () => counts, () => opened++, () => undefined);
    line.refresh();
    expect(line.render(100).join('\n')).toContain('1 running');
    expect(line.render(100).join('\n')).toContain('2 idle');
    line.handleInput('\r');
    expect(opened).toBe(1);
  });

  it('returns to the editor on Left', () => {
    let backed = 0;
    const line = new AgentsStatusline(theme, () => ({ total: 1, running: 1, idle: 0, inactive: 0 }), () => undefined, () => backed++);
    line.refresh();
    line.handleInput('\x1b[D');
    expect(backed).toBe(1);
  });
});
