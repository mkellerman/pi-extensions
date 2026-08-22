import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

export const DEFAULT_MAX_PARALLEL_AGENTS = 4;
export const MAX_PARALLEL_AGENTS = 8;

export interface AgentsConfig {
  maxParallelAgents?: number;
}

function configPath(agentDir = getAgentDir()): string {
  return join(agentDir, 'prime-agents.json');
}

export function normalizeMaxParallelAgents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_PARALLEL_AGENTS;
  return Math.max(1, Math.min(MAX_PARALLEL_AGENTS, Math.floor(value)));
}

export function loadAgentsConfig(agentDir = getAgentDir()): AgentsConfig {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath(agentDir), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const config = parsed as AgentsConfig;
    return { maxParallelAgents: normalizeMaxParallelAgents(config.maxParallelAgents) };
  } catch {
    return {};
  }
}

export function saveAgentsConfig(config: AgentsConfig, agentDir = getAgentDir()): void {
  const file = configPath(agentDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ maxParallelAgents: normalizeMaxParallelAgents(config.maxParallelAgents) }, null, 2),
  );
}
