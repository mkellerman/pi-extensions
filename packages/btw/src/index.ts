import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { BorderedLoader, sessionEntryToContextMessages, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const systemPrompt = "Answer the user's side question from the supplied conversation. Be direct. Do not continue or modify the main task.";

export default function (pi: ExtensionAPI) {
  pi.registerEntryRenderer("btw", (entry, _options, theme) => {
    const { question, answer } = entry.data as { question: string; answer: string };
    return new Text(`${theme.fg("accent", `btw: ${question}`)}\n${answer}`, 0, 0);
  });

  pi.registerCommand("btw", {
    description: "Ask a context-aware side question",
    handler: async (args, ctx) => {
      const question = args.trim();
      if (!question) {
        ctx.ui.notify("Usage: /btw <question>", "error");
        return;
      }
      if (ctx.mode !== "tui" || !ctx.model) {
        ctx.ui.notify("btw requires interactive mode and a selected model", "error");
        return;
      }

      const answer = await ctx.ui.custom<string | null>((tui, theme, _keybindings, done) => {
        const loader = new BorderedLoader(tui, theme, "Answering side question...");
        loader.onAbort = () => done(null);
        const message: UserMessage = {
          role: "user",
          content: [{ type: "text", text: question }],
          timestamp: Date.now(),
        };

        ctx.modelRegistry
          .complete(
            ctx.model!,
            {
              systemPrompt,
              messages: [
                ...ctx.sessionManager
                  .buildContextEntries()
                  .flatMap(sessionEntryToContextMessages)
                  .filter(
                    (item): item is Message =>
                      item.role === "user" || item.role === "assistant" || item.role === "toolResult",
                  ),
                message,
              ],
            },
            { signal: loader.signal, cacheRetention: "none" },
          )
          .then((response) =>
            done(
              response.stopReason === "aborted"
                ? null
                : response.content
                    .filter((part): part is { type: "text"; text: string } => part.type === "text")
                    .map((part) => part.text)
                    .join("\n"),
            ),
          )
          .catch((error) => {
            ctx.ui.notify(`btw failed: ${error instanceof Error ? error.message : String(error)}`, "error");
            done(null);
          });

        return loader;
      });

      if (answer) pi.appendEntry("btw", { question, answer });
    },
  });
}
