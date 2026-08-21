# pi-websearch — contributor & agent guide

## What this is

Web search + fetch for pi via the OpenAI Responses API's hosted `web_search`
tool, authenticated through pi's model registry. Ported with the `/steal` pipeline;
recipe in `~/.pi/steal/recipes/codex-websearch.md`.

## Architecture

```
src/types.ts             shared request/result types + injectable environment/fetch boundaries
src/responses-client.ts  build the Responses request, call it, parse text + citations (+ SSE fallback)
src/index.ts             model selection, pi auth resolution, tools, and /websearch command
```

## Invariants

- **Never log or persist credentials.** Resolve them through
  `ctx.modelRegistry.getApiKeyAndHeaders()` immediately before each request.
- **Keep model choice session-only.** `/websearch` changes the extension's model,
  not pi's active conversation model.
- **Everything external is injectable.** The client takes `FsReader` and
  `FetchLike`; tests never touch real credentials or the network.
- **Endpoints are overridable.** Keep `PI_WEBSEARCH_BASE_URL` and
  `PI_WEBSEARCH_ENDPOINT` for custom providers and diagnostics.

## Known follow-up

- Optional raw HTTP GET path for `web_fetch` (currently routes through the model's
  browser for JS/paywalled pages).

## Commands

```bash
npm test          # vitest
npm run typecheck
npm run lint
```
