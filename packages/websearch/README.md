# @mkellerman/pi-websearch

Web **search** and **fetch** for pi, using provider authentication already
configured in pi. The extension does not require a separate client installation
or read provider credential files directly.

```bash
pi install ./packages/websearch
```

## How it works

OpenAI web search uses the **Responses API**
with a hosted `web_search` tool: the model searches/browses server-side and
returns synthesized text plus source URLs. This extension registers two pi tools
that proxy to that API:

- **`web_search(query)`** — current info with cited sources.
- **`web_fetch(url)`** — the readable content of a specific URL.

Credentials come from pi's model registry. On first use, the extension lists the
authenticated OpenAI models available in pi and asks which one to use. It stores
that choice only for the current session and resolves fresh credentials before
every request, including automatic OAuth refresh.

## Supported providers

| Provider | Status | Authentication / API |
| --- | --- | --- |
| OpenAI | Supported | pi `openai` API key → Responses API |
| OpenAI Codex | Supported | pi `openai-codex` OAuth → Codex Responses API |
| Anthropic | Planned | Claude server-side web search |
| Google Gemini | Planned | Google Search grounding |
| xAI | Planned | Grok Responses API web search |
| Perplexity | Planned | Agent/Search API |

Additional provider adapters are being worked on. Until they land, the model
picker only offers supported OpenAI providers.

## `/websearch`

- `/websearch` — choose or change the model used for web access.
- `/websearch <query>` — choose the model, then run a one-off search.

The agent also calls `web_search` / `web_fetch` on its own whenever a task needs
live information.

## Configuration (overrides)

Everything has a sensible default; override via environment when needed:

| env var | effect |
| --- | --- |
| `PI_WEBSEARCH_BASE_URL` | base URL (`/responses` appended) |
| `PI_WEBSEARCH_ENDPOINT` | full endpoint URL (wins over everything) |
| `PI_WEBSEARCH_TOOL_TYPE` | hosted tool type (default `web_search`) |

The selected model is session-only. Run `/websearch` again after restarting pi.

## Develop

```bash
npm test
npm run typecheck
npm run lint
```
