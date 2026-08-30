import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeDetachShortcut, readDelegateConfigFile, readDelegateEnv, resolveDelegateConfig, resolveModelPolicy, writeDelegateConfigFile, type DelegateConfigFileIo } from '../src/config.ts';

describe('delegate configuration', () => {
  it('defaults omitted accounting to input-output while preserving explicit legacy selection', () => {
    expect(resolveDelegateConfig().tokenAccounting).toBe('input-output');
    expect(resolveDelegateConfig({ file: { tokenAccounting: 'provider-total' } }).tokenAccounting).toBe('provider-total');
  });

  it('applies explicit > file > environment > package-default precedence', () => {
    const config = resolveDelegateConfig({
      env: { PI_DELEGATE_MAX_TOKENS: '100000', PI_DELEGATE_MAX_CONCURRENT: '2' },
      file: { maxTokens: 200000, maxConcurrent: 3, tokenAccounting: 'uncached' },
      explicit: { maxTokens: 300000 },
    });
    expect(config.maxTokens).toBe(300000);
    expect(config.maxConcurrent).toBe(3);
    expect(config.tokenAccounting).toBe('uncached');
  });

  it('parses thresholds and model mappings from environment', () => {
    const env = readDelegateEnv({
      PI_DELEGATE_SOFT_BUDGET_THRESHOLDS: '[50,75,90]',
      PI_DELEGATE_MODEL_POLICIES: '{"economy":"provider/small"}',
      PI_DELEGATE_MODEL_POLICY: 'economy',
    });
    const config = resolveDelegateConfig({ env: {
      PI_DELEGATE_SOFT_BUDGET_THRESHOLDS: '[50,75,90]',
      PI_DELEGATE_MODEL_POLICIES: '{"economy":"provider/small"}',
      PI_DELEGATE_MODEL_POLICY: 'economy',
    } });
    expect(env.modelPolicies?.economy).toBe('provider/small');
    expect(config.softBudgetThresholds).toEqual([0.5, 0.75, 0.9]);
    expect(resolveModelPolicy(config.modelPolicy, config.modelPolicies)).toBe('provider/small');
  });

  it('never invents model names for unmapped policies', () => {
    expect(resolveModelPolicy('highest-capability', {})).toBeUndefined();
  });
});

describe('collapsed view settings', () => {
  it('merges field visibility and can hide cost', async () => {
    const config = resolveDelegateConfig({ file: { collapsedView: { cost: false, tokens: true } } });
    expect(config.collapsedView.cost).toBe(false);
    expect(config.collapsedView.tokens).toBe(true);
    expect(config.collapsedView.elapsed).toBe(true);

    const { collapsedRunMetrics } = await import('../src/index.ts');
    const metrics = collapsedRunMetrics({
      runId: 'run', intent: 'x', execution: 'foreground', status: 'completed', createdAt: 0, children: [],
      elapsedMs: 1250,
      usage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250, cost: 0.42 },
    }, config.collapsedView);
    expect(metrics.join(' · ')).toContain('tokens');
    expect(metrics.join(' · ')).not.toContain('$');
  });
});

describe('delegate slash command routing', () => {
  it('routes bare, settings, and prompt forms', async () => {
    const { parseDelegateCommandArgs } = await import('../src/index.ts');
    expect(parseDelegateCommandArgs('')).toEqual({ mode: 'browser' });
    expect(parseDelegateCommandArgs('  settings  ')).toEqual({ mode: 'settings' });
    expect(parseDelegateCommandArgs('fix the parser')).toEqual({ mode: 'prompt', prompt: 'fix the parser' });
  });

  it('sanitizes child session content for read-only rendering', async () => {
    const { sanitizeRenderedChildContent } = await import('../src/index.ts');
    expect(sanitizeRenderedChildContent('\u001b[31mred\u001b[0m\u0000')).toBe('red');
  });
});

describe('foreground detach setting', () => {
  it('migrates the legacy ctrl-b boolean only when the new shortcut is absent', () => {
    expect(resolveDelegateConfig({ file: { detachForegroundWithCtrlB: true } }).detachForegroundShortcut).toBe('ctrl+b');
    expect(resolveDelegateConfig({ file: { detachForegroundWithCtrlB: false } }).detachForegroundShortcut).toBeNull();
    expect(resolveDelegateConfig({ file: { detachForegroundShortcut: 'alt+b', detachForegroundWithCtrlB: false } }).detachForegroundShortcut).toBe('alt+b');
  });

  it('defaults on, accepts off/null, and falls back for invalid shortcuts', () => {
    expect(resolveDelegateConfig().detachForegroundShortcut).toBe('ctrl+shift+b');
    expect(resolveDelegateConfig({ file: { detachForegroundShortcut: null } }).detachForegroundShortcut).toBeNull();
    expect(resolveDelegateConfig({ env: { PI_DELEGATE_DETACH_SHORTCUT: 'off' } }).detachForegroundShortcut).toBeNull();
    expect(resolveDelegateConfig({ file: { detachForegroundShortcut: 'alt+b' }, explicit: { detachForegroundShortcut: 'not+a+shortcut' } }).detachForegroundShortcut).toBe('alt+b');
    expect(resolveDelegateConfig({ env: { PI_DELEGATE_DETACH_SHORTCUT: 'not+a+shortcut' } }).detachForegroundShortcut).toBe('ctrl+shift+b');
  });

  it('normalizes modifier order and rejects duplicates', () => {
    expect(normalizeDetachShortcut('Alt + Ctrl + B')).toBe('ctrl+alt+b');
    expect(normalizeDetachShortcut('shift+ctrl+f12')).toBe('ctrl+shift+f12');
    expect(normalizeDetachShortcut('ctrl+ctrl+b')).toBeUndefined();
    expect(normalizeDetachShortcut('not+a+shortcut')).toBeUndefined();
  });

  it('uses explicit > file > environment > default shortcut precedence', () => {
    expect(resolveDelegateConfig({
      env: { PI_DELEGATE_DETACH_SHORTCUT: 'alt+b' },
      file: { detachForegroundShortcut: 'ctrl+shift+b' },
      explicit: { detachForegroundShortcut: null },
    }).detachForegroundShortcut).toBeNull();
    expect(resolveDelegateConfig({
      env: { PI_DELEGATE_DETACH_SHORTCUT: 'alt+b' },
      file: { detachForegroundShortcut: 'ctrl+shift+b' },
    }).detachForegroundShortcut).toBe('ctrl+shift+b');
  });
});

describe('delegate config persistence', () => {
  it('writes atomically through a temp file and normalizes persisted config', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegate-config-'));
    const file = path.join(dir, 'delegate.json');
    writeDelegateConfigFile(file, { maxConcurrent: 3, detachForegroundShortcut: 'Alt + Ctrl + B', detachForegroundWithCtrlB: false });
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(readDelegateConfigFile(file)).toMatchObject({ maxConcurrent: 3, detachForegroundShortcut: 'ctrl+alt+b' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('cleans up the temp file when an injectable persistence step fails', () => {
    const calls: string[] = [];
    const io: DelegateConfigFileIo = {
      mkdirSync: (dir) => { calls.push(`mkdir:${dir}`); },
      writeFileSync: (file) => { calls.push(`write:${path.basename(file)}`); },
      chmodSync: (file) => { calls.push(`chmod:${path.basename(file)}`); },
      renameSync: () => { calls.push('rename'); throw new Error('rename failed'); },
      rmSync: (file) => { calls.push(`rm:${path.basename(file)}`); },
      now: () => 123,
      pid: 456,
      platform: 'darwin',
    };
    expect(() => writeDelegateConfigFile('/tmp/delegate.json', { maxConcurrent: 2 }, io)).toThrow('rename failed');
    expect(calls).toEqual(['mkdir:/tmp', 'write:.delegate.json.456.123.tmp', 'chmod:.delegate.json.456.123.tmp', 'rename', 'rm:.delegate.json.456.123.tmp']);
  });
});
