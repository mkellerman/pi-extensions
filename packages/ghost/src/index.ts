import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Rewrite the following in a natural, human voice. Vary sentence length, avoid stock AI phrasing and unnecessary rhetorical triplets, and cut anything that sounds like a LinkedIn post.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("ghost", {
    description: "Rewrite in a natural human voice",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
