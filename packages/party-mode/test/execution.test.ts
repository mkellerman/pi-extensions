import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executePartyRouting, runPiWorker, type ExecutionParticipant, type ExecutionRequest } from "../src/execution.ts";

const participants: ExecutionParticipant[] = [
  { id: "builder", name: "Builder", role: "builds" },
  { id: "skeptic", name: "Skeptic", role: "checks" },
];

function request(mode: ExecutionRequest["mode"], extra: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return { mode, topic: "A sufficiently detailed topic for routing", participants, ...extra };
}

test("session stays inline", async () => {
  let workers = 0;
  const result = await executePartyRouting(request("session"), {
    inline: async () => "room answer",
    subagent: async (participant) => { workers++; return { participantId: participant.id, text: "worker" }; },
  });
  assert.equal(result.executedRoute, "inline");
  assert.equal(result.fellBack, false);
  assert.equal(result.outputs[0].text, "room answer");
  assert.equal(workers, 0);
});

test("auto uses inline for a small turn and workers for substantive turns", async () => {
  const calls: string[] = [];
  const dependencies = {
    inline: async () => "inline",
    subagent: async (participant: ExecutionParticipant, prompt: string) => {
      calls.push(prompt);
      return { participantId: participant.id, text: participant.name };
    },
  };
  const small = await executePartyRouting(request("auto", { topic: "quick?" }), dependencies);
  const substantial = await executePartyRouting(request("auto"), dependencies);
  assert.equal(small.executedRoute, "inline");
  assert.equal(substantial.executedRoute, "subagent");
  assert.equal(calls.length, 2);
  assert.match(calls[0], /You are Builder/);
});

test("subagent aggregates usage and bounds output", async () => {
  const result = await executePartyRouting(request("subagent", { maxOutputBytes: 256 }), {
    inline: async () => "unused",
    subagent: async (participant) => ({
      participantId: participant.id,
      text: "x".repeat(400),
      usage: { input: 2, output: 3, cost: 0.01, turns: 1 },
    }),
  });
  assert.equal(result.usage.input, 4);
  assert.equal(result.usage.output, 6);
  assert.equal(result.usage.cost, 0.02);
  assert.match(result.outputs[0].text, /output truncated/);
});

test("agent-team never claims a team without a persistent team runner", async () => {
  const viaWorkers = await executePartyRouting(request("agent-team"), {
    inline: async () => "inline",
    subagent: async (participant) => ({ participantId: participant.id, text: "one shot" }),
  });
  assert.equal(viaWorkers.executedRoute, "subagent");
  assert.equal(viaWorkers.fellBack, true);

  const viaTeam = await executePartyRouting(request("agent-team"), {
    inline: async () => "inline",
    agentTeam: async () => [{ participantId: "team", text: "persistent result" }],
  });
  assert.equal(viaTeam.executedRoute, "agent-team");
  assert.equal(viaTeam.fellBack, false);
});

test("unavailable workers and thrown worker facilities silently fall back inline", async () => {
  const unavailable = await executePartyRouting(request("subagent"), {
    inline: async () => "fallback",
    invocation: null,
  });
  assert.equal(unavailable.executedRoute, "inline");
  assert.equal(unavailable.fellBack, true);

  const failed = await executePartyRouting(request("subagent"), {
    inline: async () => "fallback",
    subagent: async () => { throw new Error("facility unavailable"); },
  });
  assert.equal(failed.outputs[0].text, "fallback");

  const reportedFailures = await executePartyRouting(request("subagent"), {
    inline: async () => "fallback",
    subagent: async (participant) => ({ participantId: participant.id, text: "", error: "worker unavailable" }),
  });
  assert.equal(reportedFailures.executedRoute, "inline");
  assert.equal(reportedFailures.outputs[0].text, "fallback");
});

test("an already-aborted request does not start execution", async () => {
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  await assert.rejects(() => executePartyRouting(request("session", { signal: controller.signal }), {
    inline: async () => "no",
  }), /stop/);
});

test("Pi worker uses JSON no-session mode and captures process failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "party-execution-"));
  const script = join(dir, "fake-worker.mjs");
  await writeFile(script, `
const args = process.argv.slice(2);
if (!args.includes('--no-session') || !args.includes('--mode') || !args.includes('json')) process.exit(9);
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',model:'fake',content:[{type:'text',text:'hello'}],usage:{input:2,output:3,cacheRead:1,cacheWrite:0,cost:{total:0.25}}}}));
`);
  const worker = await runPiWorker(participants[0], "prompt", request("subagent"), {
    command: process.execPath,
    args: [script],
  });
  assert.equal(worker.text, "hello");
  assert.equal(worker.model, "fake");
  assert.equal(worker.usage?.turns, 1);
  assert.equal(worker.error, undefined);

  const failed = await runPiWorker(participants[0], "prompt", request("subagent"), {
    command: join(dir, "missing-command"),
    args: [],
  });
  assert.match(failed.error ?? "", /ENOENT/);
});
