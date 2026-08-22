# Local changes

## 0.1.0

- Based on `@tintinweb/pi-tasks` v0.8.0.
- Removed the LLM-facing `TaskExecute`, `TaskOutput`, and `TaskStop` tools.
- Removed `agentType` from `TaskCreate`.
- Reframed the package as task tracking only; `Agent` is the sole delegation mechanism.
