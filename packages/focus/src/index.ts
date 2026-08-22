import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Ignore tangents. Address only the specific request, nothing adjacent.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("focus", {
    description: "Address only the specific request",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
