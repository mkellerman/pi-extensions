import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("rewind", {
    description: "Return to an earlier prompt",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("rewind requires interactive mode", "error");
        return;
      }

      const prompts = ctx.sessionManager.getBranch().flatMap((entry) => {
        if (entry.type !== "message" || entry.message.role !== "user") return [];
        const { content } = entry.message;
        const text = (typeof content === "string"
          ? content
          : content
              .filter((part): part is { type: "text"; text: string } => part.type === "text")
              .map((part) => part.text)
              .join(" ")
        ).trim();
        return text ? [{ entry, text }] : [];
      }).reverse();

      if (!prompts.length) {
        ctx.ui.notify("No earlier prompts", "info");
        return;
      }

      const labels = prompts.map(({ text }, index) => `${index + 1}. ${text.replaceAll("\n", " ").slice(0, 80)}`);
      const selected = await ctx.ui.select("Rewind to before which prompt?", labels);
      if (!selected) return;

      await ctx.fork(prompts[labels.indexOf(selected)].entry.id, { position: "before" });
    },
  });
}
