# Pocket Harness

## Reference

- If `t3code` is linked in the repository root, use it as the T3 Code source.

## Logging

- User logs are stored in the configured `dataDir` (default `~/.pocket-harness`, configurable via `dataDir` / `POCKET_HARNESS_DATA_DIR`) and are only written when their respective toggle is enabled (both default to `false`).
- `debug.log` (`debug` / `POCKET_HARNESS_DEBUG`, also mirrored to stderr): app startup, model catalog fetches, MCP connections/requests, and ACP protocol/transport diagnostics.
- `sessions.log` (`sessionsLog` / `POCKET_HARNESS_SESSIONS_LOG`, file-only): conversation and agent work — session setup, turns, tools, model HTTP/stream timings, retries, and `[TOKENS]` lines containing privacy-safe request prefix fingerprints and per-call token/cache hit summaries (leading with `hit=...% in=... cached=... uncached=... out=...`).

## Testing

- Run the full test suite before committing changes and fix any failures before committing.
- Tests run against `dist/`, so run `npm run build` before running `node --test` after editing `src/`.
- Guard `npm run build` and `node --test` runs (verify exit status and use a timeout or `--test-force-exit` if a run hangs), because commands can occasionally stall or time out without the harness clearly reporting the stall or failure.
- Tests that launch the app or call `loadConfig()` must isolate from saved config files by setting `POCKET_HARNESS_NO_CONFIG=1` (or passing `{ noConfig: true }` / `--no-config`).
- Tests that verify default settings or config-file loading must clear any inherited `POCKET_HARNESS_*` environment variables that could override the fixture.
