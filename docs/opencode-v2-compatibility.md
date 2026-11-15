# OpenCode 2 session compatibility

OpenCode 2.3.0 keeps migrated conversations in `session_v2` and
`session_message`, while the older `session`, `message`, and `part` tables can
remain present but empty. AITerm previously listed only the older tables.

The adapter now detects the newer schema and uses read-only SQL projections
for session discovery, previews, details, model-aware resume and activity.
User text comes from `session_message.data.text`; assistant text and tools
come from its ordered `content` array. Legacy sessions remain readable, and
newer records take precedence over duplicate legacy IDs. System records and
reasoning do not appear as conversation text.

OpenCode's database is not migrated or modified. Deleting newer sessions from
AITerm is refused because the v1 trash format cannot preserve all v2 related
records. Use OpenCode itself to delete those sessions.

## Source provenance

This checkout starts at GitHub `Adroited-LLC/aiterm` commit `4cb7669`, version
0.10.111. The original native 0.10.114 checkout and its Git directory are
missing. The preserved `/home/matt/Projects/aiterm-cef` source contains newer
0.10.114 core changes: `tabs.rs`, `codex_identity.rs`, and `startup_resume.rs`.
Those core files and the startup-resume module wiring were recovered into this
checkout in a separate commit. The frontend matches that snapshot. The native
GitHub renderer/dependencies were retained; CEF was not introduced. This is a
recovered source base, not a verified reconstruction of the installed binary's
original commit. The old CEF checkout was left unchanged.

## Verification

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked --offline --lib opencode
cargo run --manifest-path src-tauri/Cargo.toml --locked --offline --example opencode_sessions_probe
```

The probe reads the real session store and reports discovery, ownership,
conversation counts, recorded models and tool counts without printing message
content, launching a model, or changing sessions.

Before testing, a consistent SQLite backup was created using SQLite's backup
API and passed `PRAGMA quick_check`:
`/home/matt/Backups/aiterm-opencode2-20261115/opencode.db`.

Do not restart the user's running AITerm or its terminals as part of installation.

## Validation on this machine (2026-11-15)

- Targeted OpenCode tests: 39 passed, 3 intentionally ignored.
- Full backend suite serially: 708 passed, 19 ignored.
- The initial parallel full run hit an unrelated filesystem-lease contention
  failure in a session-archive test; that test passed alone and the complete
  serial run passed.
- Read-only live probe: all 3 sessions resolved, with 102/11/2 conversation
  turns, 553/39/1 tool calls, and the saved OpenRouter DeepSeek model.
- Frontend TypeScript/Vite build passed.
- Installed 0.10.114 package files and binary hash were preserved separately
  before preparing the update.
