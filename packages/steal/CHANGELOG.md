# Changelog

## 0.2.0

Rebuilt as a vendor-agnostic feature-porting pipeline:

- `/steal` verbs: `locate`, `extract <vendor> <feature>`, `build <recipe>`, `recipes`, `adapters`.
- Recipe IR stored privately under `~/.pi/steal/recipes/`; generated packages are vendor-neutral by default (`--keep-source` for a private verbatim port).
- Built-in adapters for claude-code and codex; user adapters via `~/.pi/steal/adapters/<vendor>.md` (override built-ins by name); generic fallback with a prefer-source Rule #0.
- Extraction tools `steal_scan` (streamed anchor search, safe on large binaries) and `steal_dump` (windowed decode with template prettifying).
- `build` scaffolds a standalone-grade package (tests, biome, tsconfig, README, AGENTS.md) inside the monorepo by default; `--minimal` for a terse one.
- Original behavior preserved as the no-verb fallback: `/steal <text>` extracts reusable patterns.

## 0.1.0

- `/steal [text]` — extract reusable patterns from the given text.
