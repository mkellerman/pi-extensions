import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, isToolCallEventType, serializeConversation } from "@earendil-works/pi-coding-agent";
import {
  captureCurrent,
  capturePreimage,
  type Checkpoint,
  type FilePreimage,
  filesToRestore,
  loadSidecar,
  MAX_CHECKPOINTS,
  mergeCheckpoint,
  restorePreimages,
  saveSidecar,
} from "./checkpoints.js";

const ENTRY_TYPE = "rewind-checkpoint";
let previousSessionFile: string | undefined;

type PendingCapture = { checkpoint: Checkpoint; preimage: FilePreimage };
type Prompt = { id: string; parentId: string | null; text: string };

function promptText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
        ? [String(part.text)]
        : [],
    )
    .join(" ")
    .trim();
}

function promptsFrom(entries: SessionEntry[]): Prompt[] {
  return entries.flatMap((entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return [];
    const text = promptText(entry.message.content);
    return text ? [{ id: entry.id, parentId: entry.parentId, text }] : [];
  });
}

function restoredCheckpoints(entries: SessionEntry[]): Checkpoint[] {
  let checkpoints: Checkpoint[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
    const checkpoint = entry.data as Checkpoint;
    if (checkpoint?.promptId && Array.isArray(checkpoint.files)) checkpoints = mergeCheckpoint(checkpoints, checkpoint);
  }
  return checkpoints;
}

function label(text: string): string {
  return text.replaceAll("\n", " ").slice(0, 90);
}

async function guidance(ctx: ExtensionCommandContext): Promise<string | undefined> {
  const value = await ctx.ui.input("Optional summary guidance", "Leave blank for the default summary");
  return value?.trim() || undefined;
}

function messagesForSummary(entries: SessionEntry[]) {
  let compactionIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index].type === "compaction") {
      compactionIndex = index;
      break;
    }
  }
  if (compactionIndex < 0) {
    return entries.flatMap((entry) => entry.type === "message" ? [entry.message] : []);
  }
  const compaction = entries[compactionIndex];
  if (compaction.type !== "compaction") return [];
  const firstKeptIndex = entries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  const retained = firstKeptIndex < 0 ? [] : entries.slice(firstKeptIndex, compactionIndex);
  return [
    {
      role: "compactionSummary" as const,
      summary: compaction.summary,
      tokensBefore: compaction.tokensBefore,
      timestamp: new Date(compaction.timestamp).getTime(),
    },
    ...[...retained, ...entries.slice(compactionIndex + 1)]
      .flatMap((entry) => entry.type === "message" ? [entry.message] : []),
  ];
}

async function summarizeUpTo(ctx: ExtensionCommandContext, prompt: Prompt, checkpoints: Checkpoint[], customGuidance?: string): Promise<void> {
  const branch = ctx.sessionManager.getBranch();
  const index = branch.findIndex((entry) => entry.id === prompt.id);
  const prefix = messagesForSummary(branch.slice(0, index));
  const suffix = branch
    .slice(index)
    .filter((entry): entry is Extract<SessionEntry, { type: "message" }> =>
      entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message.role),
    );
  if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
    ctx.ui.notify("The active model is unavailable for summarization", "error");
    return;
  }
  ctx.ui.notify("Summarizing with the active model...", "info");
  const conversation = serializeConversation(convertToLlm(prefix));
  const response = await ctx.modelRegistry.complete(
    ctx.model,
    {
      messages: [{
        role: "user",
        content: [{ type: "text", text: [
          "Summarize the conversation excerpt for continuing the work. Preserve goals, constraints, decisions, progress, and next steps.",
          customGuidance ? `Additional guidance: ${customGuidance}` : "",
          "<conversation>",
          conversation,
          "</conversation>",
        ].filter(Boolean).join("\n") }],
        timestamp: Date.now(),
      }],
    },
    { cacheRetention: "none", sessionId: randomUUID(), signal: undefined },
  );
  const summary = response.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
  const parentSession = ctx.sessionManager.getSessionFile();
  await ctx.newSession({
    parentSession,
    setup: async (sessionManager) => {
      sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: `[Summary of earlier conversation]\n${summary}` }],
        timestamp: Date.now(),
      });
      const retained: Checkpoint[] = [];
      for (const entry of suffix) {
        const id = sessionManager.appendMessage(entry.message as Parameters<typeof sessionManager.appendMessage>[0]);
        const checkpoint = checkpoints.find((item) => item.promptId === entry.id);
        if (checkpoint) retained.push({ ...checkpoint, promptId: id });
      }
      const sessionFile = sessionManager.getSessionFile();
      if (sessionFile && retained.length) await saveSidecar(sessionFile, retained);
    },
    withSession: async (replacement) => {
      replacement.ui.setEditorText("");
      replacement.ui.notify("Replaced the earlier conversation with a summary", "info");
    },
  });
}

export default function (pi: ExtensionAPI) {
  let checkpoints: Checkpoint[] = [];
  const pending = new Map<string, PendingCapture>();
  let builtinTools = new Set<string>();
  let sessionFile: string | undefined;
  let sessionCwd = process.cwd();
  let saveQueue = Promise.resolve();

  pi.on("session_start", async (event, ctx) => {
    sessionFile = ctx.sessionManager.getSessionFile();
    sessionCwd = ctx.cwd;
    const fallback = restoredCheckpoints(ctx.sessionManager.getBranch());
    if (sessionFile) {
      try {
        checkpoints = await loadSidecar(sessionFile);
      } catch (error) {
        checkpoints = fallback;
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && event.reason === "fork" && event.previousSessionFile) {
          try {
            const promptIds = new Set(promptsFrom(ctx.sessionManager.getBranch()).map((prompt) => prompt.id));
            checkpoints = (await loadSidecar(event.previousSessionFile)).filter((checkpoint) => promptIds.has(checkpoint.promptId));
            await saveSidecar(sessionFile, checkpoints);
          } catch (parentError) {
            if ((parentError as NodeJS.ErrnoException).code !== "ENOENT" && ctx.hasUI) {
              ctx.ui.notify(`Could not inherit rewind checkpoints: ${(parentError as Error).message}`, "warning");
            }
          }
        } else if ((error as NodeJS.ErrnoException).code !== "ENOENT" && ctx.hasUI) {
          ctx.ui.notify(`Could not load rewind checkpoints: ${(error as Error).message}`, "warning");
        }
      }
    } else {
      checkpoints = fallback;
    }
    pending.clear();
    builtinTools = new Set(
      pi.getAllTools()
        .filter((tool) => tool.sourceInfo.source === "builtin")
        .map((tool) => tool.name),
    );
    if (event.previousSessionFile && ["new", "resume", "fork"].includes(event.reason)) previousSessionFile = event.previousSessionFile;
    else if (event.reason !== "reload") previousSessionFile = undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!builtinTools.has(event.toolName) || (!isToolCallEventType("edit", event) && !isToolCallEventType("write", event))) return;
    const prompt = promptsFrom(ctx.sessionManager.getBranch()).at(-1);
    if (!prompt || typeof event.input.path !== "string") return;
    const captured = await capturePreimage(ctx.cwd, event.input.path);
    if ("warning" in captured) {
      if (ctx.hasUI) ctx.ui.notify(captured.warning, "warning");
      return { block: true, reason: captured.warning };
    }
    pending.set(event.toolCallId, {
      checkpoint: { promptId: prompt.id, prompt: prompt.text, timestamp: Date.now(), files: [] },
      preimage: captured.preimage,
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    const capture = pending.get(event.toolCallId);
    if (!capture) return;
    pending.delete(event.toolCallId);
    if (event.isError) return;
    capture.checkpoint.files = [capture.preimage];
    checkpoints = mergeCheckpoint(checkpoints, capture.checkpoint);
    if (sessionFile) {
      const target = sessionFile;
      const snapshot = checkpoints.map((checkpoint) => ({
        ...checkpoint,
        files: checkpoint.files.map((file) => ({ ...file })),
      }));
      saveQueue = saveQueue.catch(() => undefined).then(() => saveSidecar(target, snapshot));
      try { await saveQueue; }
      catch (error) { if (ctx.hasUI) ctx.ui.notify(`Could not save rewind checkpoints: ${(error as Error).message}`, "warning"); }
    } else {
      pi.appendEntry(ENTRY_TYPE, capture.checkpoint);
    }
  });

  pi.registerCommand("rewind", {
    description: "Restore code or conversation to an earlier prompt",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("rewind requires an interactive UI", "error");
        return;
      }
      await ctx.waitForIdle();
      const chronologicalPrompts = promptsFrom(ctx.sessionManager.getBranch());
      const prompts = [...chronologicalPrompts].reverse();
      const choices = [
        ...(previousSessionFile ? ["Previous session"] : []),
        ...prompts.map((prompt, index) => `${index + 1}. ${label(prompt.text)}`),
      ];
      if (!choices.length) {
        ctx.ui.notify("No prompts to rewind", "info");
        return;
      }
      const selected = await ctx.ui.select("Rewind to which prompt?", choices);
      if (!selected) return;
      if (selected === "Previous session" && previousSessionFile) {
        await ctx.switchSession(previousSessionFile);
        return;
      }
      const offset = previousSessionFile ? 1 : 0;
      const prompt = prompts[choices.indexOf(selected) - offset];
      if (!prompt) return;
      const promptOrder = chronologicalPrompts.map((item) => item.id);
      const promptIndex = promptOrder.indexOf(prompt.id);
      const oldestRetainedIndex = Math.min(
        ...checkpoints.map((checkpoint) => promptOrder.indexOf(checkpoint.promptId)).filter((index) => index >= 0),
      );
      const codeHistoryCovered = checkpoints.length < MAX_CHECKPOINTS || promptIndex >= oldestRetainedIndex;
      const files = codeHistoryCovered ? filesToRestore(checkpoints, prompt.id, promptOrder) : [];
      const actions = [
        ...(files.length ? ["Restore code and conversation"] : []),
        "Restore conversation",
        ...(files.length ? ["Restore code"] : []),
        "Summarize from here",
        "Summarize up to here",
        "Never mind",
      ];
      const action = await ctx.ui.select("What should be rewound?", actions);
      if (!action || action === "Never mind") return;

      if (action === "Restore code") {
        if (!await ctx.ui.confirm("Restore code?", `Overwrite ${files.length} file(s) with their checkpoint state?`)) return;
        await restorePreimages(sessionCwd, files);
        ctx.ui.notify(`Restored ${files.length} file(s)`, "info");
        return;
      }

      if (action === "Restore code and conversation") {
        if (!await ctx.ui.confirm("Restore code and conversation?", `Overwrite ${files.length} file(s) and fork the conversation?`)) return;
        const rollback = await captureCurrent(sessionCwd, files);
        await restorePreimages(sessionCwd, files);
        try {
          const result = await ctx.fork(prompt.id, { position: "before" });
          if (result.cancelled) await restorePreimages(sessionCwd, rollback);
        } catch (error) {
          await restorePreimages(sessionCwd, rollback);
          throw error;
        }
        return;
      }

      if (action === "Restore conversation") {
        await ctx.fork(prompt.id, { position: "before" });
        return;
      }

      const customGuidance = await guidance(ctx);
      if (action === "Summarize from here") {
        const target = prompt.parentId;
        if (!target) {
          ctx.ui.notify("Nothing precedes this prompt to navigate to", "warning");
          return;
        }
        const result = await ctx.navigateTree(target, {
          summarize: true,
          customInstructions: customGuidance,
        });
        if (!result.cancelled) ctx.ui.setEditorText(prompt.text);
        return;
      }
      await summarizeUpTo(ctx, prompt, checkpoints, customGuidance);
    },
  });
}
