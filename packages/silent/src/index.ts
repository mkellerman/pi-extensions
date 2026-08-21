import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Do the work without narration or commentary. Output only the final artifact.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("silent", {
    description: "Return only the final artifact",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
