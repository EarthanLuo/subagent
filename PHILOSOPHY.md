# Design philosophy

**The parent decides what to delegate, to whom, on which model and what to do next. The engine executes one bounded child session per request.** A queue is not a workflow. A run receipt is not permission to run again.

## 1. Keep orchestration outside the engine

Start, wait, inspect, steer and stop compose without a scheduler service, routing table, preset role, workflow language or implicit follow-up. Discovery describes available models, not their quality. Runtime definitions are data. A parent can use one inline definition and never manage a role catalog. No companion extension is required.

Code size is a constraint. New code should prevent a demonstrated failure or buy a measurable capability, not create a second execution path. Prefer removing accidental complexity to maintaining parallel implementations.

## 2. Give each state a lifetime

`RunRegistry` owns admission order, in-flight slots, progress, terminal results, observers and retention. `AgentRegistry` owns role discovery and runtime names. A submitted job keeps its selected definition even if the parent redefines the role. The Pi host owns its lazy child model runtime, not the parent account or an injected runtime.

Runs are live capabilities, not conversation state. Tree navigation drains jobs and forgets runtime roles. Replacement and shutdown also retire the host. A new runtime uses a new run-ID prefix. No branch read, reload or resume rehydrates a session, resurrects a job or replays a tool call.

## 3. One execution path and one terminal commit

Foreground and detached batches enter the same queue. A batch limit narrows eligibility; it does not start an invisible second pool. The registry commits exactly one result per job and frees a slot only after cleanup has been attempted. Invalid IDs reject a control operation before it acts. Parallel launches are independent attempts, not an atomic transaction: report partial outcomes, never restart the batch to reconstruct missing data.

Planning separates the deterministic decision from realpath checks. The SDK verifies the resolved model and actual session selection. An effort tier requires explicit inputs and never infers a model or thinking level from a role or price.

## 4. Enforce boundaries where work happens

The session directory, not a model-supplied `cwd`, establishes the default root. Resolve real paths at launch. Honor project trust before loading roles or context. A read-only profile removes command execution including PowerShell. An empty allowlist stays empty. The host supplies an isolated resource loader, not another copy of the parent extension stack. SDK preflight checks guard against work after cancellation.

These are restrictions on which session and tools Pi can invoke. They do not isolate the filesystem, network or OS account. Time and cost limits cannot revoke a request already delivered, a process already started or unreported charges.

## 5. Keep human controls local

`/subagent-status` opens the run list, even with arguments or no jobs. A run ID can focus a row but cannot trigger an action. Esc exits one level. A stop confirmation names one ID and defaults to cancellation. The model uses the same operations directly, without requiring a terminal. Child processes marked by `PI_SUBAGENT_CHILD=1` cannot register or use these tools.

## 6. Inspect evidence, not live handlers

Pi owns the history. Only matched call IDs from the supplied active branch support historical claims. Unmatched evidence stays unknown. `details` contain bounded projections; do not copy prompts, free-form results, session IDs or raw failures there. Native Pi arguments and result text are still sensitive.

Only pure decisions can be simulated: for example, which selected runs were eligible for a stop given their recorded states. That decision says nothing about remote cancellation. Never fetch current credentials, open a session or ask a model to fill a historical gap. Do not add a generic inspector or second log here.

## 7. Make failure and pending work visible

`queued`, `running`, `completed` and `failed` retain their original meanings. A phase qualifies live work; a failure kind explains a terminal result. Accepted is not completed, a wait timeout is not a run timeout, and steering accepted is not proof that the model acted. Empty, errored, aborted, unfinished and provider-truncated responses fail closed. A local display limit never changes a valid result into a provider failure.

All views derive from the registry. Active and recent omissions are counted independently. The detailed list has no last-N cutoff beyond actual retention. Selection follows IDs, not row numbers. Handle narrow screens, control sequences and long text without discarding the stored result.

## 8. Own cleanup and resource bounds

A queued abort settles immediately. A late open must dispose without prompting. Streaming after cleanup cannot restart a timer. Waiters release listeners when the wait ends; cancellation of the wait alone cannot stop another caller's work. Abort, disposal and scope changes must tolerate repeated calls. Time-bound non-cooperative cleanup and report uncertainty rather than waiting forever.

No always-on timer, watcher, result file, daemon or background policy loop. A visible widget needs a clock only for elapsed time and recent-row expiry. Headless sessions need none.

## 9. Keep the contract executable

Test both the observed outcome and the forbidden side effect: no late prompt, no hidden run, no over-budget write, no duplicate stop, no replay during inspection. Use synthetic data and a loopback provider to check the installed Pi interfaces, not just mocks. Keep costs, limitations, compatibility and verification steps in the [README](README.md), [development notes](DEVELOPMENT.md) and [changelog](CHANGELOG.md).
