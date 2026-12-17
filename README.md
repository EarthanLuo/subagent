# subagent-engine

Minimal rebuild of the `pi-subagents` runtime core. It keeps one capability: launching child Pi subagent sessions and returning their results.

See [PHILOSOPHY.md](PHILOSOPHY.md) for the design principles behind the core.

## Architecture

```text
subagent tool  +  wait / status / steer / stop tools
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
- The Pi SDK is loaded lazily on the first launch and one `ModelRuntime` is shared by all children.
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

## Tool surface

| Tool | Purpose |
|---|---|
| `subagent` | Start one child or parallel `tasks`; `agent` is a registered name or an inline definition; blocks by default, `detached: true` returns run ids |
| `subagent_agents` | List agents, define a named runtime agent, or remove one |
| `subagent_wait` | Wait for ids (or active runs), `mode: "all"` or `"any"`, optional `timeoutMs` |
| `subagent_status` | Read in-memory state, current tool and partial output |
| `subagent_steer` | Send a steering message to a running child |
| `subagent_stop` | Stop selected runs or all active runs |
| `/subagent-status` | Show detailed retained runs in the TUI |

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
| `src/tool.ts` | `subagent` TypeBox schema, validation, result rendering |
| `src/engine.ts` | single/parallel run lifecycle, progress, abort, usage |
| `src/plan.ts` | pure `AgentProfile + request → LaunchPlan` |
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
