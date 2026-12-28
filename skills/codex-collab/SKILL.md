---
name: codex-collab
description: >-
  Orchestrate multi-agent collaboration between Antigravity and the local OpenAI
  Codex CLI via the codex-bridge MCP server (`codex_health`, `codex_ask`,
  `codex_reply`, `codex_review`). Use whenever the user asks to work together
  with Codex, get a second opinion from Codex, delegate coding or debugging to
  Codex, or run an independent cross-model code review.
---

# Collaborating with OpenAI Codex (`codex-collab`)

This skill defines how Antigravity coordinates with the local OpenAI Codex CLI
through the `codex-bridge` MCP server.

## Available MCP Tools

Look for the MCP server registered by the `codex-bridge` plugin (typically
`codex-bridge_codex`):

1. **`codex_health`**: Verify Codex CLI binary resolution, version, and
   `codex doctor` status (auth/connectivity). Call this first if a Codex call
   fails unexpectedly.
2. **`codex_ask`**: Start a fresh non-interactive Codex turn (`codex exec`).
   - Always pass an explicit `cwd` pointing to the active workspace when working
     on a project.
   - Defaults to `sandbox: "read-only"`. Pass `sandbox: "workspace-write"` ONLY
     when delegating concrete file edits.
   - Always capture the `thread_id` from the response header (`thread_id: ...`).
3. **`codex_reply`**: Continue an existing Codex thread (`codex exec resume`)
   using `thread_id`. Prefer this over `codex_ask` for follow-ups, counter-arguments,
   or feeding back test failures.
4. **`codex_review`**: Request an independent read-only code review.
   - In Git repos: pass `uncommitted: true`, `base: "<branch>"`, or
     `commit: "<sha>"`.
   - Outside Git repos (or to review specific files with custom criteria): pass
     `files: [...]` and/or `focus: "..."`.

## Collaboration Playbooks

### 1. Second-Opinion Architecture & Planning (Read-Only)
1. Draft your plan or architecture proposal first.
2. Call `codex_ask` with `sandbox: "read-only"` and `cwd` set to the project
   root. Include the goal, your proposed design, and ask Codex to challenge
   assumptions, identify hidden edge cases, and suggest simpler alternatives.
3. If Codex raises substantial objections, synthesize the trade-offs or run one
   focused `codex_reply` round to converge, then present the unified plan to the
   user.

### 2. Independent Adversarial Code Review (Write -> Cross-Review)
1. Implement your changes and run local tests first.
2. Call `codex_review` (`uncommitted: true` in Git repos, or `files: [...]` with
   `focus` otherwise).
3. Triage Codex's P0–P3 findings critically (verify against the actual code — do
   not blindly accept false positives).
4. Fix valid issues, re-run verification, and optionally send one final
   `codex_reply` confirmation round if a P0/P1 architectural change was made.
   Stop after at most 2–3 rounds.

### 3. Delegated Implementation (Orchestrator -> Codex Worker -> Verifier)
1. Define clear file ownership, acceptance criteria, and constraints before
   calling `codex_ask` with `sandbox: "workspace-write"`.
2. Do NOT edit files in the same directory while Codex is running.
3. When Codex completes, inspect `Files Changed` and `Commands Executed by Codex`,
   read the modified files, and run tests yourself.
4. If tests fail or gaps remain, send the exact error output back via
   `codex_reply` using the saved `thread_id` (keep total fix rounds <= 3).

### 4. Stuck-Bug Pair Debugging
1. Package the exact symptom, minimal repro, stack trace, and hypotheses already
   ruled out.
2. Call `codex_ask` (`sandbox: "read-only"`, optional `effort: "high"`) asking
   for root-cause hypotheses you haven't tested yet.
3. Test Codex's top hypothesis locally and feed back the observed output via
   `codex_reply`.

## Troubleshooting

- **Usage limit / quota error**: Codex surfaces messages such as *"You've hit
  your usage limit... try again at ..."*. Report the exact reset time to the
  user instead of retrying in a loop.
- **Timeout**: The bridge returns any `thread_id` captured before timing out.
  Check partial progress or resume cleanly with `codex_reply`, or narrow the
  delegated task scope.
- **Binary not found**: Run `codex_health` to inspect binary resolution. Users
  can override the executable path by setting `CODEX_BIN` in
  `mcp_config.json`'s `env` map.
