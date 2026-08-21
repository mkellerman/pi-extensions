/**
 * playbooks.ts — The operating manuals injected as prompts for each verb.
 *
 * These encode the craft (the five-stage porting process) as instructions the
 * model follows, keeping the extension itself thin. Adapter/reading guidance is
 * spliced in by the command handler.
 */

import type { ArtifactKind, LocatedArtifact } from "./types.js";

/** Legacy generic behavior — kept as the no-verb fallback. */
export const GENERIC_STEAL = `Extract the strongest reusable ideas and patterns from the following, then apply them originally without copying distinctive wording.`;

const STAGES = `## The porting process

1. **Locate** — find the vendor's real artifact (binary, bundle, source, or
   config tree), not its docs. Classify how it must be read.
2. **Extract** — pull the feature's actual definition: prompt templates, flag
   parsing, persisted state, output schema, caps, phase structure. The prompt
   text is the value; the wiring around it is the spec.
3. **Reconstruct the contract** — write it down as a recipe: what a
   reimplementation must satisfy, independent of the vendor.
4. **Map & note deviations** — map each vendor primitive to a pi equivalent, and
   record everything that cannot be replicated exactly plus the chosen
   approximation.
5. **Materialize** — generate a pi extension from the recipe (a separate step:
   \`steal build\`).`;

export interface ExtractContext {
	feature: string;
	vendor: string;
	adapterBody: string;
	located: LocatedArtifact[];
	readingByKind: Array<{ kind: ArtifactKind; strategy: string }>;
	recipeTemplate: string;
	recipePath: string;
}

export function extractPlaybook(ctx: ExtractContext): string {
	const locatedText =
		ctx.located.length > 0
			? ctx.located.map((a) => `- ${a.path}  [${a.kind}]${a.note ? ` — ${a.note}` : ""}`).join("\n")
			: "- (nothing auto-located — locate it manually per the adapter guidance)";
	const readingText = ctx.readingByKind
		.map((r) => `- **${r.kind}**: ${r.strategy}`)
		.join("\n");

	return `You are extracting the **${ctx.feature}** feature from **${ctx.vendor}** into a vendor-neutral recipe.

${STAGES}

This command covers stages 1–4: produce a recipe file. Do NOT generate an
extension yet — that is \`steal build\`.

${ctx.adapterBody}

## Located artifacts

${locatedText}

## Reading strategy by artifact kind

${readingText}

## Extraction tools

Prefer the steal_scan / steal_dump tools for large artifacts — they return only
the matched regions, not the whole file:

- \`steal_scan(path, query)\` → byte offsets + previews for an anchor phrase.
- \`steal_dump(path, offset, before?, after?)\` → decode a window around an offset.

Grep/Read directly for source-repo and config-tree artifacts.

## Deliverable

Fill in the recipe template below and save it (via Write) to:

  ${ctx.recipePath}

This file is PRIVATE to ~/.pi/steal and may quote source material verbatim — it
is never copied into a distributable package. Capture the source fingerprint
(vendor + version + offsets) precisely so the extraction can be repeated when the
vendor updates.

### Recipe template

${ctx.recipeTemplate}`;
}

export interface BuildContext {
	recipeName: string;
	recipeBody: string;
	packageName: string;
	targetDir: string;
	neutralize: boolean;
	standalone: boolean;
}

export function buildPlaybook(ctx: BuildContext): string {
	const neutralityClause = ctx.neutralize
		? `## Neutrality (REQUIRED)

Every generated file must be **fully vendor-neutral**: do not name the source
vendor, do not reproduce its distinctive wording, and rewrite prompts into your
own phrasing that achieves the same behavior. The recipe's "Neutralization
notes" list the terms to rewrite. Provenance stays only in the private recipe,
never in the package. Reimplement the behavior; do not copy the text.`
		: `## Attribution

This build keeps source phrasing (a verbatim port). Keep it PRIVATE — do not
publish it. For a distributable package, rebuild with neutralization on.`;

	const scaffoldClause = ctx.standalone
		? `## Package shape — standalone-grade, inside the monorepo

Generate a full independently-publishable package at:

  ${ctx.targetDir}

Include:
- \`package.json\` — name "${ctx.packageName}", its own devDependencies
  (vitest, biome, typescript), scripts (test, typecheck, lint, build), a
  \`pi.extensions\` entry, peerDependencies on the pi packages it uses, and a
  \`dependencies\` block for anything runtime (e.g. typebox).
- \`src/\` — the extension, split into focused modules (types, the feature
  logic, prompts, and index.ts wiring), matching the style of neighbouring
  packages.
- \`test/\` — vitest tests for the feature's contract (parsing, state, caps,
  output shape). Inject dependencies so tests need no live model.
- \`README.md\`, \`AGENTS.md\`, \`biome.json\`, \`tsconfig.json\`, \`CHANGELOG.md\`.

The monorepo already installs and type-checks workspaces; the package must pass
\`npm run check --workspace <name>\`, its own \`npm test\`, and \`biome check\`.`
		: `## Package shape — minimal

Generate a minimal package at ${ctx.targetDir}: \`package.json\`,
\`src/index.ts\`, \`README.md\`, \`tsconfig.json\` — matching the terse style of
the smaller packages in this monorepo.`;

	return `You are materializing a pi extension from the recipe **${ctx.recipeName}**.

${scaffoldClause}

${neutralityClause}

## How to work

1. Read the recipe's Contract, Concept map, and Deviation ledger — they are the
   spec. Implement the contract, wire each vendor primitive to its pi
   equivalent, and honor every deviation's approximation.
2. Map the feature onto installed pi extensions where relevant (e.g. subagents
   via @tintinweb/pi-subagents, task tracking via @tintinweb/pi-tasks) rather
   than reinventing them.
3. Write tests first for the contract's observable behavior, then make them pass.
4. Run the package's typecheck, tests, and lint; fix until green.
5. Report what you generated, the deviations carried over, and anything the
   recipe left unresolved.

## Recipe

${ctx.recipeBody}`;
}
