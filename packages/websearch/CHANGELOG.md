# Changelog

## 0.1.0

Initial release — web search & fetch for pi:

- `web_search` and `web_fetch` proxy the Responses API's hosted `web_search` tool.
- Credentials resolve through pi's model registry before every request and are never logged or persisted.
- First use and `/websearch` prompt for an authenticated OpenAI model; the choice is session-only.
- OpenAI API-key and OpenAI Codex OAuth providers are supported.
- SSE parsing handles the Codex streaming response format.
