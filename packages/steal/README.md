# @mkellerman/pi-steal

A vendor-agnostic **feature-porting pipeline** for pi. Point it at another coding
agent — Claude Code, Codex, Cursor, and others — extract a feature into a
private, vendor-neutral **recipe**, then materialize that recipe as a clean pi
extension.

```bash
pi install ./packages/steal
```

## Why a pipeline

Porting a feature well is a repeatable craft with distinct stages: **locate** the
vendor's real artifact (not its docs), **extract** the feature's actual
definition (prompts, flags, state, caps, output shape), **reconstruct the
contract**, **map** each primitive to a pi equivalent while recording what can't
be replicated, and **materialize** it. `/steal` encodes that craft.

The intermediate **recipe** is the key idea: extraction produces a spec file, and
generation reads from it. That means re-extraction on a vendor update is a diff,
cross-vendor synthesis is possible, and the neutral/verbatim split has a natural
home.

## Verbs

```
/steal locate [vendor]              find stealable artifacts on this machine
/steal extract <vendor> <feature>   extract a feature into a recipe
/steal build <recipe> [name] [--minimal] [--keep-source]   generate a pi extension
/steal recipes                      list saved recipes
/steal adapters                     list vendor adapters
/steal <anything else>              extract reusable patterns from text (fallback)
```

- **`extract`** injects an operating manual: the porting process, the matching
  vendor adapter (artifact locations + concept map), auto-located artifacts, the
  reading strategy for each artifact kind, and a recipe template to fill. It
  stops at the recipe — it does not generate code.
- **`build`** reads a recipe and generates the extension. By default it produces a
  **standalone-grade package** (own tests, biome, tsconfig, README, AGENTS.md)
  inside the monorepo; `--minimal` produces a terse one.

## Recipes are private; output is neutral

Recipes live globally in `~/.pi/steal/recipes/` and may quote source material
verbatim — they are the working notes, not a distributable. Everything `build`
generates is **fully vendor-neutral** by default: no source vendor named, no
distinctive wording reproduced, behavior reimplemented in your own phrasing.
Provenance stays in the recipe. (Pass `--keep-source` for a verbatim port —
which you must then keep private.)

## Adapters

An adapter tells `extract` where a vendor's artifacts live, how to read them, and
how its primitives map to pi. Two ship built in:

- **claude-code** — compiled Bun binary + `~/.claude` config tree; anchor-scan +
  region-dump technique; concept map (Agent tool → pi-subagents, effort → thinking
  levels, CLAUDE.md → AGENTS.md).
- **codex** — source-first (it's largely open-source); binary/bundle fallback.

Add or override any adapter with markdown in `~/.pi/steal/adapters/<vendor>.md` —
a global adapter with a built-in's name overrides it. Unknown vendors fall back
to a generic strategy whose Rule #0 is *prefer readable source over binary
archaeology*.

## Extraction tools

Two registered tools make binary archaeology mechanical and token-cheap — they
return only matched regions, never the whole file:

- **`steal_scan(path, query)`** — stream-search a file (safe on hundred-MB
  binaries) for an anchor phrase; returns byte offsets + previews.
- **`steal_dump(path, offset, before?, after?)`** — extract and decode a byte
  window (prettifies `\uXXXX` and escaped newlines so minified templates read
  cleanly).

## Fallback

With no recognized verb, `/steal <text>` keeps its original meaning: extract the
strongest reusable ideas from the text and apply them without copying wording.

## Develop

```bash
npm test        # vitest (from the package dir)
npm run typecheck
npm run lint
```
