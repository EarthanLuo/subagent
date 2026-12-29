# Changelog

## [0.2.0]

- Keep all seven model tools. The parent still chooses roles, models, thinking and workflow. Foreground and detached batches now share one queue, including batch-limited jobs and queued cancellation.
- `/subagent-status` opens a live list. A supplied ID preselects a row instead of printing direct details. Open a row for scrollable results, steering and confirmed single-run stop. The widget reports hidden active and recent rows separately. A long-running job no longer disappears behind the last 20 completions.
- Show actual model and thinking when available, phase, elapsed and queue time, live tool/turn counts, reported usage and classified failure. Waiting no longer leaves timed-out listeners on outstanding jobs. Stop reports already-finished and already-stopping IDs separately.
- Guard project trust, session-root containment, actual model selection, empty tool allowlists, read-only PowerShell exclusion and late SDK work. No child package discovery or cache warming. Child sessions use an isolated in-memory settings projection, not the project's extension stack.

### Compatibility and migration

- **Persistent `details` now contain metadata, not full requests or responses.** Keep using `runIds`, `runs`, `results`, `completed` and `pending` where applicable. Read returned text from Pi's tool-result `content`. Don't expect `task`, `output`, `error`, `sessionId` or role `systemPrompt` in these projections. Native Pi history can still contain arguments and replies. Existing files are not rewritten.
- Treat `run-*` IDs as opaque. A fresh engine has a new prefix. `/tree` now stops outstanding jobs and drops runtime roles and retained runs, as do session replacement, `/reload` and exit. Old IDs cannot be resumed.
- A mixed batch reports `isError: true` and `outcome: "partial"` while retaining successful results. Wait identifies the finished run even when only one of several is ready, and reports failed children as errors. A wait deadline alone is pending, not a request to retry. Clipped result text retains run IDs. Check per-run results before doing more work.
- For source maintainers: the internal module singleton `getChildModelRuntime()` has moved to the owning `PiSessionHost.getModelRuntime()`. Use `engine.listModels()` for discovery. The package's only public export remains the Pi extension entry point.
- The tool admits up to 200 outstanding jobs. Duplicate IDs are selected once. An empty ID array is rejected; omit IDs deliberately to target all active jobs. Explicit host execution timeouts are ceilings. Overlong timer values are rejected rather than becoming 1 ms timers.
- A top-level `cwd` cannot enlarge the session root. Project roles are resolved from the trusted session directory. `tools: []` and an allowlist filtered to zero now mean **no tools**. Use literal names, not SDK tool modifiers. Project settings and third-party extension providers are not loaded into child sessions. Missing selections, disallowed routes and unresolved defaults fail instead of selecting a different provider.

## [0.1.0]

Initial in-memory runtime, dynamic roles, policy and execution budgets, detached handles, wait/status/steer/stop, status widget, child model discovery and explicit effort selection.
