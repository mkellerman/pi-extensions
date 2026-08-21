# pi-steal — contributor & agent guide

## What this is

A vendor-agnostic feature-porting pipeline. `/steal` extracts a feature from
another coding agent into a private recipe (`~/.pi/steal/recipes/`), then
materializes it as a vendor-neutral pi extension.

## Architecture

```
src/index.ts            command verbs (locate/extract/build/recipes/adapters) + steal_scan/steal_dump tools + generic fallback
src/types.ts            shared types (artifact kinds, adapter, recipe, probes)
src/locate.ts           artifact discovery over injectable probes + per-kind reading strategy
src/extract-tools.ts    scan (streamed anchor search) + dump (windowed decode) + prettify
src/recipe-store.ts     ~/.pi/steal recipe library + template
src/playbooks.ts        the injected operating manuals (extract/build) + generic fallback text
src/adapters/           built-in vendor adapters (claude-code, codex) + registry with global markdown override
```

## Invariants

- **Recipes are private; generated packages are neutral.** `build` defaults to
  neutralization: no source vendor named, no distinctive wording reproduced.
  Only `--keep-source` produces a verbatim port, and the playbook then marks it
  keep-private. Never invert this default.
- **Rule #0 — prefer source over binary archaeology.** Every adapter and the
  generic guidance says so. Binary scan/dump is the fallback path.
- **Extraction tools return regions, not files.** `scan` streams in overlapping
  chunks so a hundred-MB binary is safe; `dump` reads a bounded window with a
  positional read. Don't reintroduce whole-file `readFileSync` on the hot path.
- **`homedir()` is resolved lazily** (recipe-store, adapters) so tests can mock
  it. Don't hoist store paths into module-level consts.
- **Adapters are data.** New vendors should be addable as `~/.pi/steal/adapters/
  <vendor>.md` without code changes; a global adapter overrides a same-named
  built-in.

## Design language

Mirrors the tintinweb pi extensions (pi-tasks / pi-subagents) used elsewhere in
this monorepo: typebox tool params, file-backed state under `~/.pi/`, biome +
vitest + strict tsc, injected dependencies for testability.

## Commands

```bash
npm test            # vitest run
npm run typecheck   # tsc --noEmit
npm run lint        # biome check src/ test/
```
