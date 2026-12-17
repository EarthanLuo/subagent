# Design Philosophy

> **A small, fast, clearly bounded execution substrate that the parent agent can program freely — not an orchestration framework with its own workflows and default roles.**

## Core principles

### 1. Primitives over fixed flows

The engine provides mechanism, not orchestration opinions.

- Do not add fixed chains, workflow DSLs, schedules, missions, or preset pipelines to the core.
- Give the parent agent composable primitives: `start`, `wait`, `status`, `steer`, `stop`.
- Let the parent decide sequence, parallelism, branching, dynamic fanout and loops from actual intermediate results.

The extension says what it can do. The parent agent decides what to do.

### 2. No implicit default roles

The extension ships no default agents and makes no assumptions about task division.

- Roles are user/parent policy, not framework worldview.
- The parent can define named agents at runtime or pass an inline definition for one call.
- Optional user/project markdown files provide persistence, not mandatory defaults.
- Definitions are data: name, system prompt, tools, model, thinking, read-only policy and context policy.

### 3. Code size is a design constraint

Fewer lines are a feature when the capability stays clear.

- Eliminate duplicate execution paths rather than patching over them.
- A new capability must earn its place in code, latency, tokens and maintenance.
- Prefer redesign over preserving accidental complexity or compatibility shims.
- Keep the core in-memory and dependency-light until a real requirement demands more.

Complexity must buy a concrete capability; otherwise it is debt.

### 4. Stability and security are hard boundaries

Reliability comes from enforced bounds, not from asking the model to behave.

- Timeouts: overall run, launch and stall timeout.
- Cancellation: abort must stop and dispose the child, even if it does not cooperate.
- Resource limits: concurrency queue, task/output size, turns, tool calls and cost.
- Policy: allowed roots, allowed models, read-only/mutating tool exclusion.
- Fail closed: truncated, errored, aborted or empty terminal results are failures.
- Error classification: `validation`, `policy`, `budget`, `timeout`, `aborted`, `child`, `unknown`.
- Policy is configured by the host/engine, never relaxed by model input.

Host policy constraints are explicit and verifiable. They are not advertised as an OS sandbox when the child still runs with the user's local permissions.

### 5. Conservative defaults, explicit growth

Start with the smallest closed loop and let capabilities grow only from demonstrated need.

- In-memory run state is enough until background persistence is required.
- No daemon, watcher, polling loop, result files or UI surface in the core.
- Add worktree isolation, process sandboxing, durable resume, audit logs or RPC only when a concrete use case justifies the cost.
- Do not pre-build a framework for hypothetical future needs.

### 6. Parent orchestrates, engine executes

The responsibility split is deliberate:

```text
Parent agent:
  understand goal -> decide strategy -> choose/define agents
  -> observe results -> decide next step

Engine:
  validate policy -> launch child session -> execute
  -> return result and control handles
```

The engine must not silently make product decisions for the parent, and the parent must not bypass the engine's safety bounds.

## Decision checklist

Before adding a feature to the core, ask:

1. Does it add a fixed flow where the parent could already compose the result?
2. Does it impose a default role, workflow or opinion the user did not choose?
3. Does it create a second execution path?
4. Is the benefit measurable in leverage, reliability, speed or token cost?
5. Is the safety constraint enforced by the host rather than left to the model?
6. Does failure close the operation instead of reporting optimistic success?
7. Can the parent still understand, inspect and control what is running?

If a proposal fails these questions, it does not belong in the core.

## Non-goals for the core

- Bundled default agents
- Fixed chains or workflow scripting engines
- Schedules, missions and project management
- Always-on background daemons
- Implicit compatibility layers for removed behavior
- UI, inspector and external integrations before they are needed
- Pretending policy rules are a hard OS security boundary

## Current mapping

| Principle | Current implementation |
|---|---|
| Primitives over flows | `subagent`, `subagent_wait`, `subagent_status`, `subagent_steer`, `subagent_stop` |
| No default roles | no bundled agents; `subagent_agents({ define })` and inline `agent` definitions |
| Code size | small `src/` core with one `ChildSession` execution path |
| Hard boundaries | timeouts, abort/dispose, concurrency queue, budgets, `allowedRoots`, `allowedModels`, `readOnly`, `errorKind` |
| Conservative defaults | in-memory sessions and run registry; no daemon, files or polling |
| Parent orchestrates | detached handles + wait/status/steer/stop; parent chooses every next call |
