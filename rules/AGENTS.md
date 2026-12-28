# Codex Bridge Collaboration Guardrails

When delegating work to OpenAI Codex via the `codex-bridge` MCP tools (`codex_health`, `codex_ask`, `codex_reply`, `codex_review`):

- **Default to read-only**: Keep `sandbox: "read-only"` for brainstorming, architecture second opinions, debugging analysis, and code review. Pass `sandbox: "workspace-write"` only when explicitly delegating file modifications.
- **Avoid write races**: Never edit the same files concurrently while Codex is running in `workspace-write` mode. Wait for Codex to finish, inspect its changes, and then run verification locally.
- **Keep thread continuity**: Capture the returned `thread_id` and use `codex_reply` for follow-up debate, test failure handoffs, or second-round reviews instead of spawning fresh threads.
- **Bound review loops**: Cap Antigravity <-> Codex back-and-forth review cycles at 2-3 rounds; stop once P0/P1 issues are resolved and verification passes.
