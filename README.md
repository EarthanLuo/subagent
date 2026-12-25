# subagent-engine

Minimal rebuild of the `pi-subagents` runtime core. It keeps one capability: launching child Pi subagent sessions and returning their results.

See [PHILOSOPHY.md](PHILOSOPHY.md) for the design principles behind the core.

## Architecture

```text
subagent tool  +  subagent_models  +  wait / status / steer / stop tools
   └─ requestsFrom(params)
        └─ SubagentEngine (in-memory RunRegistry)
             ├─ start() / startMany()      return run handles immediately
             ├─ wait() / status() / steer() / stop()
             ├─ AgentRegistry.resolve()    runtime + project/user markdown agents
             ├─ planRun()                  pure request → LaunchPlan
             ├─ SessionHost.open()         Pi AgentSession boundary
             │    └─ PiSessionHost         lazy SDK, shared ModelRuntime, in-memory session
             └─ ChildRunResult             output + usage + error + duration
```

- One request = one child `AgentSession`; the parent composes orchestration by choosing start/wait/status/steer/stop calls.
- No fixed chain or workflow DSL. Runs can be started detached and composed adaptively from their results.
- Foreground only. Results return through the tool call; no daemon, file watcher, polling loop, result files, or status scanner.
- Session storage is in-memory, so there is no per-run disk I/O.
- The Pi SDK is loaded lazily on the first launch and one `ModelRuntime` is shared by all children; `subagent_models` reads candidates from that same child runtime.
- No bundled agents. The parent defines agents at runtime or reuses project/user markdown files.
- Agent discovery is synchronous and cached; no watchers.
- Every run has a wall-clock timeout (30 minutes by default, `timeoutMs` per call or task), plus launch and stall timeouts.
- Abort and timeout abort and dispose the child session even if the child does not cooperate.
- Truncated, errored, aborted and empty terminal responses fail closed; transient intermediate errors do not poison a later success.

## Stability and security policy

Configure the engine, not the tool call, so the model cannot relax it:

```ts
new SubagentEngine({
  allowedRoots: ["/path/to/project"], // cwd must resolve inside these roots
  allowedModels: ["anthropic/*"],     // exact model or provider/*
  readOnly: true,                     // strips bash/write/edit/apply_patch
  maxConcurrentRuns: 8,               // excess runs queue
  maxTaskChars: 100_000,
  maxOutputChars: 50_000,
  maxTurns: 200,
  maxToolCalls: 1000,
  maxCost: 5,
  launchTimeoutMs: 60_000,
  stallTimeoutMs: 300_000,
});
```

- `allowedRoots` defaults to the call cwd and uses real paths, so `..` and symlinks cannot escape.
- Agents can declare `readOnly: true` (or `acceptanceRole: read-only`) to strip mutating tools themselves.
- Failures carry `errorKind`: `validation`, `policy`, `budget`, `timeout`, `aborted`, `child`, `unknown`.
- `allowedRoots` and `readOnly` are policy constraints, not an OS sandbox: tools still run with the user's local permissions.
- `allowedModels` also filters `subagent_models` output and is enforced by `planRun` for effort requests; PiSessionHost additionally re-checks the exact model and thinking level against the child runtime's credential-ready candidates.

## Tool surface

| Tool | Purpose |
|---|---|
| `subagent` | Start one child or parallel `tasks`; `agent` is a registered name or an inline definition; blocks by default, `detached: true` returns run ids |
| `subagent_models` | Read-only list of credential-ready child chat models with `provider/id`, supported thinking levels, context and input/output reference prices per million; optional exact `provider` filter and `offset` paging (max 50 per page) |
| `subagent_agents` | List agents, define a named runtime agent, or remove one |
| `subagent_wait` | Wait for ids (or active runs), `mode: "all"` or `"any"`, optional `timeoutMs` |
| `subagent_status` | Read in-memory state, current tool and partial output |
| `subagent_steer` | Send a steering message to a running child |
| `subagent_stop` | Stop selected runs or all active runs |
| `/subagent-status` | Show detailed retained runs in the TUI |

## Model selection and effort

The parent agent owns model and effort decisions. Nothing in this extension hard-codes model rankings, auto-routes models, or uses a static provider/model table. Call the read-only `subagent_models` tool on demand for real candidates, pick the model and thinking level yourself, and do not treat `max` support as a measure of model strength:

- It calls the same child `ModelRuntime.getAvailable()` source used by `PiSessionHost`, not the main session's model registry, and applies the engine's `allowedModels` policy.
- Each row shows `provider/id`, the model's actual supported thinking levels from Pi, context window, and input/output reference price per million. `provider` is an exact filter.
- Output is paginated (at most 50 models per page); pass `offset` for the next page.
- It makes no chat request, keeps no model-list cache, and never exposes API keys, headers or base URLs. It only reports models with configured credentials; that is not proof of permission or quota. Real access and quota are checked on the first model request, so do not repeatedly probe.

Four effort levels name the parent's selected task tier; they do not map to models or thinking levels automatically:

| Effort | Meaning for the parent's decision |
|---|---|
| `fast` | Quick lookup |
| `standard` | Regular development |
| `deep` | Complex debugging |
| `expert` | High-risk design |

Single requests and each `tasks[]` item can pass `effort`, but an effort task must also explicitly pass an exact full `model` (`provider/id`) and a `thinking` level the model actually supports. Explicit call fields override role defaults. Missing fields fail with an error pointing to `subagent_models`. The examples below use valid candidates in this workspace (`deepseek/deepseek-flash` with `low`; `deepseek/deepseek-v4-pro` with `high` or `max`); discover current candidates first with `subagent_models` rather than treating these as a default mapping:

```ts
subagent({
  agent: "reviewer",
  task: "Audit the concurrency change for races.",
  effort: "deep",
  model: "deepseek/deepseek-v4-pro",
  thinking: "high",
});

subagent({
  tasks: [
    { agent: "scout", task: "Map the auth entry points.", effort: "fast", model: "deepseek/deepseek-flash", thinking: "low" },
    { agent: "worker", task: "Implement the fix.", effort: "expert", model: "deepseek/deepseek-v4-pro", thinking: "max" },
  ],
});
```

- Top-level `effort` is rejected when `tasks[]` is used; pass it on each task item instead.
- `planRun` validates required effort fields and existing policies (including `allowedModels`).
- Before actually creating a session, `PiSessionHost` verifies the exact `provider/id` and thinking level against the same child runtime `getAvailable()` candidates and Pi's `getSupportedThinkingLevels(matchedModel)`. It uses the matched model object, with no fuzzy match, silent clamp or fallback. If the model or level is unavailable, the error returns to the parent; the engine never switches models or replays automatically.
- For effort tasks, `effort`, `model` and `thinking` stay traceable in result details and run status, including detached runs (also shown by `subagent_status`/`/subagent-status`).
- Requests without `effort` keep the previous model inheritance, role-default and resolution behavior unchanged.

## TUI

In interactive Pi sessions a live widget appears below the editor while runs are active or queued, and stays for 8 seconds after the last run settles. It shows:

- run id, label/agent, queued/running/completed/failed state
- current tool and elapsed time
- task preview, partial output and classified errors
- active run count in the footer status bar

The `/subagent-status [runId]` command prints the detailed view including usage and error details.

Detached runs live in the parent process memory: they survive the tool call returning, but not the extension/session shutting down.

## Files

| File | Responsibility |
|---|---|
| `index.ts` | Pi extension entry and child-recursion guard |
| `src/tool.ts` | tool schemas, result rendering and tool registration |
| `src/requests.ts` | tool params → requests and detached run summaries |
| `src/models.ts` | child model listing/paging, exact effort verification and formatting |
| `src/engine.ts` | single/parallel run lifecycle, progress, abort, usage |
| `src/plan.ts` | pure `AgentProfile + request → LaunchPlan`, effort validation and model policy |
| `src/tui.ts` | live status widget, footer status and `/subagent-status` |
| `src/agents.ts` | runtime definitions and optional user/project markdown discovery |
| `src/pi-host.ts` | Pi SDK adapter (`createAgentSession`) |
| `src/types.ts` | shared engine types |

## Agent definitions

The extension ships no default agents. The parent can define them at runtime:

```ts
subagent_agents({
  define: {
    name: "reviewer",
    description: "Read-only review",
    systemPrompt: "Review the diff for defects.",
    tools: ["read", "grep", "find", "ls"],
    readOnly: true,
  },
});

subagent({ agent: "reviewer", task: "Review this change." });
```

Or pass an inline definition directly:

```ts
subagent({
  agent: { name: "scout", systemPrompt: "Map the auth flow.", tools: ["read", "grep", "find", "ls"] },
  task: "Find the auth entry points.",
});
```

Named definitions live in session memory and are highest priority. Optional markdown files are also discovered from `<cwd>/.pi/agents/*.md` / `<cwd>/.agents/*.md` (project) and `~/.pi/agent/agents/*.md` (user). Frontmatter keys: `name`, `description`, `model`, `thinking`, `tools`, `excludeTools`, `readOnly`, `inheritProjectContext`; the body is the system prompt.

## Test and benchmark

```bash
node --experimental-strip-types --test test/*.test.ts
node --experimental-strip-types bench/engine-bench.ts
```

The benchmark measures orchestration overhead with a no-op host only; real run time is dominated by model and tool latency.
