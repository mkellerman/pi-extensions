import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Return the result as a complete, standalone artifact. Use a fenced code block when the artifact is code or structured text, with no surrounding commentary.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("artifacts", {
    description: "Format the result as a standalone artifact",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
