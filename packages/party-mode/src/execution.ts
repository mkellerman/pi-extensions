import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";

export type ExecutionMode = "session" | "auto" | "subagent" | "agent-team";
export type ExecutedRoute = "inline" | "subagent" | "agent-team";

export interface ExecutionParticipant {
  id: string;
  name: string;
  role: string;
  voice?: string;
}

export interface ExecutionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

export interface WorkerResult {
  participantId: string;
  text: string;
  usage?: Partial<ExecutionUsage>;
  model?: string;
  error?: string;
}

export interface ExecutionRequest {
  mode: ExecutionMode;
  topic: string;
  participants: ExecutionParticipant[];
  cwd?: string;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  maxConcurrency?: number;
  /** Extra context shared with each independent participant. */
  context?: string;
}

export interface ExecutionResult {
  requestedMode: ExecutionMode;
  executedRoute: ExecutedRoute;
  outputs: WorkerResult[];
  usage: ExecutionUsage;
  /** True when the requested capability was unavailable and a lesser route ran. */
  fellBack: boolean;
}

export interface ExecutionDependencies {
  /** Produces the normal in-session, multi-voice response. */
  inline: (request: ExecutionRequest) => Promise<string | WorkerResult[]>;
  /** Optional native/public one-shot worker facility. Defaults to ephemeral Pi subprocesses. */
  subagent?: (participant: ExecutionParticipant, prompt: string, request: ExecutionRequest) => Promise<WorkerResult>;
  /** Supply only for a real persistent team implementation. */
  agentTeam?: (request: ExecutionRequest) => Promise<WorkerResult[]>;
  /** Override subprocess invocation, mainly for embedding and tests. */
  invocation?: { command: string; args?: string[] } | null;
}

const DEFAULT_OUTPUT_CAP = 64 * 1024;
const DEFAULT_CONCURRENCY = 4;
const EMPTY_USAGE: ExecutionUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

function bounded(text: string, limit: number): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > limit) end--;
  return `${text.slice(0, end)}\n[output truncated: ${bytes - Buffer.byteLength(text.slice(0, end), "utf8")} bytes omitted]`;
}

function invocationForCurrentProcess(): { command: string; args: string[] } {
  const script = process.argv[1];
  if (script && !script.startsWith("/$bunfs/root/") && existsSync(script)) {
    return { command: process.execPath, args: [script] };
  }
  const executable = basename(process.execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/.test(executable)
    ? { command: "pi", args: [] }
    : { command: process.execPath, args: [] };
}

function participantPrompt(participant: ExecutionParticipant, request: ExecutionRequest): string {
  return [
    `You are ${participant.name}. Your role: ${participant.role}.`,
    participant.voice ? `Character guidance: ${participant.voice}` : "",
    request.context ? `Shared context:\n${request.context}` : "",
    `Topic: ${request.topic}`,
    "Respond from your perspective with concrete reasoning. Do not impersonate the other participants and do not claim persistent membership in a team.",
  ].filter(Boolean).join("\n\n");
}

function addUsage(total: ExecutionUsage, usage?: Partial<ExecutionUsage>): void {
  if (!usage) return;
  for (const key of Object.keys(total) as Array<keyof ExecutionUsage>) total[key] += usage[key] ?? 0;
}

function parseEvent(line: string, state: { text: string; usage: ExecutionUsage; model?: string; error?: string }): void {
  let event: any;
  try { event = JSON.parse(line); } catch { return; }
  if (event.type !== "message_end" || event.message?.role !== "assistant") return;
  const message = event.message;
  const text = Array.isArray(message.content)
    ? message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
    : "";
  if (text) state.text = text;
  state.usage.turns++;
  const usage = message.usage;
  if (usage) {
    state.usage.input += usage.input ?? 0;
    state.usage.output += usage.output ?? 0;
    state.usage.cacheRead += usage.cacheRead ?? 0;
    state.usage.cacheWrite += usage.cacheWrite ?? 0;
    state.usage.cost += usage.cost?.total ?? 0;
  }
  state.model ??= message.model;
  if (message.stopReason === "error" || message.stopReason === "aborted") state.error = message.errorMessage ?? message.stopReason;
}

export async function runPiWorker(
  participant: ExecutionParticipant,
  prompt: string,
  request: ExecutionRequest,
  invocation = invocationForCurrentProcess(),
): Promise<WorkerResult> {
  const cap = Math.max(256, request.maxOutputBytes ?? DEFAULT_OUTPUT_CAP);
  const args = [...invocation.args, "--mode", "json", "-p", "--no-session", prompt];
  return await new Promise<WorkerResult>((resolve) => {
    const state = { text: "", usage: { ...EMPTY_USAGE }, model: undefined as string | undefined, error: undefined as string | undefined };
    let stdout = "";
    let stderr = "";
    let settled = false;
    let aborted = false;
    const child = spawn(invocation.command, args, { cwd: request.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const finish = (code: number | null, processError?: Error) => {
      if (settled) return;
      settled = true;
      request.signal?.removeEventListener("abort", abort);
      for (const line of stdout.split("\n")) parseEvent(line, state);
      const diagnostic = processError?.message || state.error || (code && code !== 0 ? stderr.trim() || `worker exited with code ${code}` : undefined);
      resolve({ participantId: participant.id, text: bounded(state.text, cap), usage: state.usage, model: state.model, error: aborted ? "aborted" : diagnostic });
    };
    const abort = () => {
      aborted = true;
      child.kill("SIGTERM");
      const timer = setTimeout(() => { if (!settled) child.kill("SIGKILL"); }, 1_000);
      timer.unref?.();
    };
    child.stdout.on("data", (chunk) => { stdout = bounded(stdout + chunk.toString(), cap * 4); });
    child.stderr.on("data", (chunk) => { stderr = bounded(stderr + chunk.toString(), cap); });
    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));
    if (request.signal?.aborted) abort();
    else request.signal?.addEventListener("abort", abort, { once: true });
  });
}

async function parallelMap<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function inlineResult(request: ExecutionRequest, inline: ExecutionDependencies["inline"]): Promise<WorkerResult[]> {
  const value = await inline(request);
  return typeof value === "string" ? [{ participantId: "session", text: value }] : value;
}

/** Route a Party Mode turn without overstating unavailable runtime capabilities. */
export async function executePartyRouting(request: ExecutionRequest, dependencies: ExecutionDependencies): Promise<ExecutionResult> {
  if (request.signal?.aborted) throw request.signal.reason ?? new Error("aborted");
  const cap = Math.max(256, request.maxOutputBytes ?? DEFAULT_OUTPUT_CAP);
  const finish = (route: ExecutedRoute, outputs: WorkerResult[], fellBack: boolean): ExecutionResult => {
    const usage = { ...EMPTY_USAGE };
    const boundedOutputs = outputs.map((output) => ({ ...output, text: bounded(output.text, cap) }));
    for (const output of boundedOutputs) addUsage(usage, output.usage);
    return { requestedMode: request.mode, executedRoute: route, outputs: boundedOutputs, usage, fellBack };
  };

  if (request.mode === "session" || request.participants.length === 0) {
    return finish("inline", await inlineResult(request, dependencies.inline), request.mode !== "session");
  }
  if (request.mode === "agent-team" && dependencies.agentTeam) {
    return finish("agent-team", await dependencies.agentTeam(request), false);
  }

  const shouldDispatch = request.mode === "subagent" || request.mode === "agent-team" ||
    (request.mode === "auto" && request.participants.length > 1 && request.topic.trim().length >= 24);
  if (!shouldDispatch) return finish("inline", await inlineResult(request, dependencies.inline), false);

  const invocation = dependencies.invocation === undefined ? invocationForCurrentProcess() : dependencies.invocation;
  const worker = dependencies.subagent ?? (invocation
    ? ((participant: ExecutionParticipant, prompt: string, req: ExecutionRequest) => runPiWorker(participant, prompt, req, { command: invocation.command, args: invocation.args ?? [] }))
    : undefined);
  if (!worker) return finish("inline", await inlineResult(request, dependencies.inline), true);

  try {
    const outputs = await parallelMap(request.participants, request.maxConcurrency ?? DEFAULT_CONCURRENCY,
      (participant) => worker(participant, participantPrompt(participant, request), request));
    if (outputs.every((output) => output.error)) {
      return finish("inline", await inlineResult(request, dependencies.inline), true);
    }
    return finish("subagent", outputs, request.mode === "agent-team");
  } catch (error) {
    if (request.signal?.aborted) throw request.signal.reason ?? error;
    return finish("inline", await inlineResult(request, dependencies.inline), true);
  }
}
