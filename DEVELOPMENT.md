# Developing subagent

## Run locally

`index.ts` is the only Pi package entry. Pi provides the `@earendil-works/pi-coding-agent`, `pi-ai`, `pi-tui` and `typebox` peers. There is no build, runtime install, generated registry or companion extension. Baseline: Windows, Node.js 22.24.0 and Pi 1.12.0. Use the actual installed Pi bundle, not a shell launcher, for the smoke test.

```sh
npm test
npm run bench
# PI_MODULES is the node_modules directory containing @earendil-works/pi-coding-agent.
PI_MODULES="$PI_MODULES" npm test
npm run test:pi -- "$PI_MODULES/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
# With TypeScript 5.9 available:
tsc --noEmit --moduleResolution bundler --module esnext --baseUrl "$PI_MODULES" --typeRoots "$PI_MODULES/@types"
npm pack --dry-run
```

The dependency-free suite substitutes schema and TUI peers through `test/peers.mjs`. Set `PI_MODULES` to use the installed peers and enable the separate offline SDK case. The latter injects a synthetic stream, delays auth preflight, checks actual tool selection and proves that a blocked write never creates its marker. Unit fixture directories are under ignored `node_modules/.fixtures`.

`test/pi-smoke.mjs` starts the real interactive CLI with a pipe-backed terminal, synthetic home/agent/session paths, a minimal environment and a loopback-only OpenAI-compatible endpoint. It does not use the operator's provider keys, models, history or settings. The script checks all seven tool declarations and recorded call/result IDs. After Pi exits, it follows each final leaf's parent IDs, checks `inspectBranch` on each branch separately, excludes the abandoned sibling and simulates stop eligibility from the recorded baseline. In the live UI it opens the menu both empty and with an ID, cancels stop and steer, scrolls back, resizes from 100 to 32 columns and checks widget and details. It drives a detached batch, timeout, steering, stop, wait, foreground success and failed model selection. It holds a provider response open before each of `/reload`, `/new`, `/tree` and `/quit` and requires the socket to close. Browsing the tree must not interrupt work before navigation is committed. It checks that only parent sessions persist. Replacing the runtime must not rerun a child.

Smoke fixtures stay in ignored `test/.pi-smoke-*` directories. Set `PI_CAPTURE=1` to also save the synthetic `widget.ansi` and `detail.ansi` streams. For the README screenshots, feed each stream into a 100×40 terminal emulator (here `@xterm/headless` 6.0), rasterize the visible cells with their actual foreground colors, and crop to the widget or details. Do not compose rows by hand or capture a real session. These are terminal captures, not tests of a physical console or IME.

## Where to change behavior

| Owner | Contract |
| --- | --- |
| `src/schemas.ts`, `src/requests.ts`, `src/tool.ts` | Pi declarations, input normalization, context/abort ownership, seven independently callable operations and bounded replies. The TUI is never the tool execution path. |
| `src/agents.ts` | Runtime role definitions, user files and trusted project roles. Runtime > project > user. Resolve before queueing, not after a later redefinition. |
| `src/plan.ts` | `decideLaunch` applies deterministic policy. `planRun` resolves paths against real directories and attaches context and signal. It is **not** pure. |
| `src/models.ts`, `src/pi-host.ts` | Catalog projection and selection; one lazy, independently owned Pi model runtime per host. Only the host creates SDK sessions, verifies actual selection, binds tools and releases its runtime. |
| `src/engine.ts` | Stable `SubagentEngine` facade, limits, admission, role binding, control operations and lifetime. |
| `src/runs.ts` | One in-memory registry: FIFO eligibility, batch slots, status snapshots, settlement, wait subscriptions and retention. |
| `src/execution.ts` | One bounded `SessionHost.open` → `ChildSession.prompt` attempt, including events, terminal checks, cancellation and cleanup. No workflow or retry loop. |
| `src/receipts.ts` | Allowlisted projections, pure stop eligibility and read-only matching of supplied branch records. |
| `src/tui.ts`, `src/view.ts` | TUI-only subscription, recent-row clock, widget and interactive picker. Views consume `RunStatus`; they never own work. |

## Invariants to preserve

1. A job enters `queued`. Acquiring one global and one batch slot moves it to `running` (`opening` → `prompting` → `settling`, or `stopping` on cancellation). `settled` is a single terminal commit: `completed` or `failed` with `errorKind`. A queued abort skips opening. Slots remain reserved through cleanup. Selection validates all IDs before stopping any. The same ID repeated is one target.
2. The eligible FIFO skips a batch at its own concurrency cap, so unrelated work can use idle global slots. The parent receives results in input order. Per-execution time starts on admission to a slot; `queueMs` is separate. `timeoutMs` on wait affects the observer only. A timeout, stall or budget interrupt aborts the child; cancellation remains distinct from timeout. No terminal state is inferred from a `tool_execution_end` or an intermediate failed assistant message.
3. A batch owns one external abort listener. A wait owns a removable settlement callback, timer and optional abort listener. Cleanup invalidates event callbacks before unsubscribe/dispose. A late opening disposes without prompting. Non-cooperative disposal has a one-second waiting bound; failure or timeout is not proof that external work stopped. The SDK gate checks cancellation before executing a tool and around model preflight. Abort cannot roll back effects already performed.
4. Metadata on a queued job is the requested selection; planning adds defaults, and a bound session reports the effective model and thinking. `tool_execution_start` counts attempted tools; end events remove the matching call ID. Assistant end events count turns and aggregate reported input, output, cache read/write and cost. Missing provider accounting contributes zero; these are **reported totals**, not verified billing or a promise of zero cost. The extension does not add a second durable usage ledger. A budget is enforced at observed boundaries, not before provider billing.
5. On successful `/tree` navigation, close operations and discard handles and runtime roles. On `session_shutdown`, close UI, abort and drain, then dispose the owned model runtime. Pi replaces the extension instance on reload, new, resume or fork. There is no recovery from JSONL. `PI_SUBAGENT_CHILD=1` blocks registration and execution. This host's own SDK children get no extension factories; the environment flag is not their isolation mechanism.

## Policy and model selection

Configure limits on the engine, not in model tool input. Example for an embedding:

```ts
const engine = new SubagentEngine({
  allowedRoots: [workspace], allowedModels: ["approved/*"], readOnly: true,
  maxConcurrentRuns: 8, maxTaskChars: 100_000, maxOutputChars: 50_000,
  maxTurns: 200, maxToolCalls: 1000, maxCost: 5,
  timeoutMs: 1_800_000, launchTimeoutMs: 60_000, stallTimeoutMs: 300_000,
});
```

`maxCost` is optional and per child. An explicit engine `timeoutMs` cannot be enlarged by the request. Timers are positive integers up to 2,147,483,647 ms. `allowedRoots` defaults to the caller's directory. Real paths are checked per launch, including symlinks. Only identical root and target paths reuse a resolution within that check. This restricts initial cwd, **not** which paths a tool can access. An explicit allowlist cannot expand into Pi defaults. `readOnly` limits inherited or selected tools to `read`, `ls`, `find` and `grep`; it does not add them. Check Pi's callable set (including deferred tools) after binding and check the same policy before tool execution. Neither policy is an OS sandbox.

Roles can be named at runtime with `subagent_agents({ define: { name, systemPrompt, ... } })`, supplied inline, or discovered as Markdown. The flat frontmatter supports `name`, `description`, `tools`, `excludeTools`, `model`, `thinking`, `readOnly` and `inheritProjectContext`; the body is the system prompt. Lists can be comma-separated or simple block lists. The legacy `acceptanceRole: read-only` is recognized. User roles come from `<Pi agent dir>/agents`. Trusted project roles come from `<session cwd>/.pi/agents`, then `.agents`. Discovery is cached, not watched. Project instructions require trust plus explicit inheritance.

Normal selection prefers request fields, then role defaults, then the parent. With no explicit model or parent the SDK adapter requires a complete configured Pi user default. Ordinary CLI shorthand and supported `:thinking` suffixes still use Pi's resolver; actual session thinking may be clamped by Pi for ordinary tasks. An effort request must provide both fields itself. Launch checks the exact unambiguous `provider/id` and supported thinking against the same credential-ready catalog as discovery. No fuzzy effort match, downgrade, virtual route or automatic alternate provider. `allowedModels` supports exact IDs and `provider/*`; the final check compares the actual provider boundary.

The child host uses an in-memory session, a no-discovery resource loader and a read-only projection of user settings including model defaults, default tools, image, retry and compaction preferences. It does not install packages, load the parent's extensions, inherit project settings, warm caches or write settings. With user retries disabled it also disables provider retries and overflow replay via automatic compaction. Normal SDK retry behavior can otherwise apply within one prompt. Parent-only dynamic provider registrations and ephemeral API keys are not copied. A host-injected model runtime is borrowed, never disposed as an owned one.

## Inspect without executing

Treat Pi's call arguments and model-facing result `content` as sensitive, even for failed operations. `details` are persistent too: project run IDs, phase, selection, time, reported usage, outcome and failure category. Do not copy raw tasks, system prompts, responses, steering text, session IDs, credentials or provider diagnostics. `textTruncated` describes the aggregate tool text, `outputTruncated` a local per-child limit, and a provider `length` stop is a failed child. A launch acceptance receipt is not proof of eventual success. A detached result exists in history only if an operation observed it there.

`inspectBranch(ctx.sessionManager.getBranch())` accepts branch records, not an engine. It pairs by Pi `toolCallId` and tool name, preserves failures and returns `unknown` when evidence is missing. It never searches a sibling branch or resolves a live ID. `decideStop(structuredClone(details.before))` can simulate eligibility for the **recorded selection** only when that baseline exists. Compare the simulation's `requested` and `unchanged` with the receipt, not with current runs. `decideLaunch` requires known profile, request and policy inputs; it cannot reproduce filesystem, credentials, availability or a model response. Missing evidence means unsupported, not a reason to call the handler. These are extension-local pure helpers, not an Inspector dependency or a live replay API.

## Performance and release checks

`bench/engine-bench.ts` runs a no-op host with the real planner, timers, progress and queue. It warms each scenario and verifies ordered output, turn count and success. Each process measures 1,000 singles, 250 batches of eight and 100 batches of 32 (eight slots). Run identical drivers from the same cwd on both revisions, alternating at least five fresh processes each. Compare median ms/run and range. This measures **orchestration**, including filesystem checks, not provider latency. Never claim a model speedup from it.

Windows / Node 22.24.0, `71b9480` vs 0.2.0, same checked driver, seven alternating fresh processes per side. Each cell is median ms/run [min–max]. All 86,800 timed runs were checked.

| Batch | Before | After | Change |
| --- | --- | --- | --- |
| Single | 0.2632 [0.2623–0.2655] | 0.1962 [0.1949–0.1974] | −25.5% |
| ×8 | 0.2073 [0.2070–0.2089] | 0.1363 [0.1356–0.1369] | −34.2% |
| ×32 | 0.1833 [0.1810–0.1851] | 0.1169 [0.1160–0.1187] | −36.2% |

A separate instrumented process per side counted 12,491 → 6,258 `fs.realpathSync` calls including imports and warmups, about 895 → 476 ms inside those calls. The identical-root fast path removes one redundant resolution per run, not the containment check. The roughly 0.07 ms per-run improvement is small beside even the synthetic CLI reviews (tens of milliseconds). Other paths and filesystems may differ.

0.2.0 verification on the same machine: 62 tests with stand-ins plus one SDK skip; 63 passed with Pi peers. The isolated CLI produced 17 paired results, 16 on the final branches, 34 parent and eight child loopback requests, and only two parent session files. Separately, the 22 files from `npm pack --dry-run` loaded under a different path containing spaces. `pi -e .` exposed one command without installing a package; two `pi install .` calls against an empty fixture home left one package registration.

Before shipping, rerun both suites, the isolated CLI smoke and package dry run, inspect every changed or new file, verify screenshots, links, version and privacy, and separately verify a clean checkout/restore from the intended published source. Local host success does not establish cross-machine or live provider compatibility.
