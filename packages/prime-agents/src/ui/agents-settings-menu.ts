import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { Container, type SettingItem, SettingsList, Spacer, Text } from '@earendil-works/pi-tui';
import {
  DEFAULT_MAX_PARALLEL_AGENTS,
  type AgentsConfig,
  normalizeMaxParallelAgents,
  saveAgentsConfig,
} from '../agents-config.js';
import type { SubagentRuntime } from '../runtime/index.js';

export type AgentsSettingsUI = {
  custom<T>(
    factory: (tui: unknown, theme: any, keybindings: unknown, done: (result: T) => void) => unknown,
    options?: { overlay?: boolean; overlayOptions?: unknown },
  ): Promise<T>;
};

export async function openAgentsSettingsMenu(
  ui: AgentsSettingsUI,
  config: AgentsConfig,
  runtime: SubagentRuntime,
  onBack?: () => Promise<void>,
): Promise<void> {
  await ui.custom((_tui, theme, _keybindings, done) => {
    const items: SettingItem[] = [
      {
        id: 'maxParallelAgents',
        label: 'Maximum parallel agents',
        description:
          'Caps concurrently executing child agents across foreground, background, and inline dispatches. ' +
          'Additional agents remain queued. Four is recommended for predictable cost and provider load.',
        currentValue: String(config.maxParallelAgents ?? DEFAULT_MAX_PARALLEL_AGENTS),
        values: ['1', '2', '3', '4', '6', '7', '8'],
      },
    ];

    const list = new SettingsList(
      items,
      10,
      getSettingsListTheme(),
      (id, value) => {
        if (id !== 'maxParallelAgents') return;
        const limit = normalizeMaxParallelAgents(Number(value));
        config.maxParallelAgents = limit;
        saveAgentsConfig(config);
        runtime.setMaxConcurrent(limit);
      },
      () => done(undefined),
    );

    class SettingsPanel extends Container {
      handleInput(data: string) {
        list.handleInput(data);
      }
    }

    const root = new SettingsPanel();
    root.addChild(new Text(theme.bold(theme.fg('accent', '⚙  Agent Settings')), 0, 0));
    root.addChild(new Spacer(1));
    root.addChild(list);
    return root;
  });

  if (onBack) await onBack();
}
