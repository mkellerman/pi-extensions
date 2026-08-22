import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildPrompt, type ReviewMode, type ReviewOptions } from "./prompts.ts";

const MODES = ["quality", "full", "trace", "nfr", "ci"] as const;

export function parseArgs(raw: string): ReviewOptions {
  const tokens = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  let mode: ReviewMode = "quality";
  let changed = false;
  let fix = false;
  let write = true;
  let output: string | undefined;
  const target: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i].replace(/^(?:"|')|(?:"|')$/g, "");
    if (i === 0 && (MODES as readonly string[]).includes(token)) mode = token as ReviewMode;
    else if (token === "--changed") changed = true;
    else if (token === "--fix") fix = true;
    else if (token === "--no-write") write = false;
    else if (token === "--output") {
      const value = tokens[i + 1]?.replace(/^(?:"|')|(?:"|')$/g, "");
      if (!value) throw new Error("--output requires a path");
      output = value;
      write = true;
      i += 1;
    } else if (token.startsWith("--output=")) {
      output = token.slice("--output=".length);
      if (!output) throw new Error("--output requires a path");
      write = true;
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown option: ${token}`);
    } else target.push(token);
  }

  if (changed && target.length > 0) throw new Error("Use either --changed or an explicit target, not both");
  return { mode, target: target.join(" "), changed, fix, write, output };
}

const description =
  "Audit tests for deterministic quality and scoring; full mode also reviews requirements traceability, NFR evidence, test architecture, and CI gates";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("test-review", {
    description,
    getArgumentCompletions(prefix) {
      const items = [
        ...MODES.map((value) => ({ value, label: value, description: `${value} review mode` })),
        { value: "--changed", label: "--changed", description: "Review only changed test artifacts" },
        { value: "--fix", label: "--fix", description: "Apply safe test-only fixes after reporting" },
        { value: "--output", label: "--output", description: "Choose the Markdown report path" },
        { value: "--no-write", label: "--no-write", description: "Return the report in chat only" },
      ];
      const matches = items.filter((item) => item.value.startsWith(prefix));
      return matches.length ? matches : null;
    },
    handler: async (args, ctx) => {
      try {
        let effectiveArgs = args.trim();
        if (!effectiveArgs && ctx.hasUI) {
          const choice = await ctx.ui.select("What would you like to review?", [
            "Quality — score determinism, isolation, and maintainability",
            "Full — quality, traceability, NFRs, architecture, and CI",
            "Trace — quality plus requirements coverage and risk",
            "NFR — quality plus non-functional readiness evidence",
            "CI — quality plus test architecture and CI readiness",
          ]);
          if (!choice) return;
          effectiveArgs = choice.split(" — ", 1)[0].toLowerCase();
        }
        const options = parseArgs(effectiveArgs);
        pi.sendUserMessage(buildPrompt(options));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`${message}. Usage: /test-review [quality|full|trace|nfr|ci] [--changed|target] [--fix] [--output path] [--no-write]`, "error");
      }
    },
  });
}
