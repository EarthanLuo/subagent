# subagent

**Give Pi several independent tasks, watch them run, and redirect or stop one without interrupting the others.**

Suppose you want a second look at a scheduler. One reviewer can check queue fairness while two others look at timeouts and model selection. Pi chooses how to split the work. Each child gets a fresh session, and the widget below the editor shows which reviews are still in progress.

![Pi's subagent widget shows Queue fairness running while Model policy and Timeout handling have finished.](assets/widget.png)

*Both screenshots are cropped from the actual Pi 1.12.0 terminal UI, built-in dark theme. The local test provider simulated the reviews, timings reflect local execution, and token and cost data are synthetic.*

**Before you delegate:** Each child can make billable model requests and use local tools. The child provider receives its role, task, steering messages, selected context and subsequent tool results. The parent receives the returned text. Don't put secrets in prompts or assume that `readOnly` protects sensitive files. Children use the same OS account as Pi; this is **not a sandbox**. Installing the extension or browsing runs starts no children. To prevent delegation, disable the extension or remove its package.

## Try it in Pi

Tested on Windows with Pi **1.12.0** and Node.js **22.24.0**. Pi supplies the runtime dependencies. Use a chat model with credentials available to Pi's child runtime, not just a temporary provider in the parent session. No other extension, role file or configuration is required.

From this checkout of **0.2.0**, try one session or install the local package for future sessions:

```sh
pi -e .
# Or, to keep using this checkout:
pi install .
```

To use the version on GitHub instead (which may differ from this checkout):

```sh
pi -e git:github.com/EarthanLuo/subagent
# Or install it:
pi install git:github.com/EarthanLuo/subagent
```

Choose one source. If Pi is already open, finish any live children before `/reload`. Open `/subagent-status`: a fresh session should show **No subagent runs retained**. Press **Esc** to close it.

In a checkout with `src/engine.ts`, `src/runs.ts` and `src/models.ts`, paste this into Pi:

> Use `subagent` with three detached tasks. Define each reviewer inline with `readOnly: true` and `tools: ["read"]`. Label them Queue fairness, Timeout handling and Model policy. Have them review src/runs.ts, src/engine.ts plus src/execution.ts, and src/models.ts respectively. Ask each for one concrete risk or “no issues found”. Wait for their IDs and summarize the results. Do not modify files.

Pi returns run IDs first. **Accepted doesn't mean completed.** Open `/subagent-status` while the reviewers work. A fast review may already be in the finished section. The widget shows up to eight active and three recent runs, counts hidden rows separately and drops each finished row after eight seconds. The menu keeps up to 200 runs, evicting finished runs first.

## Read a review or change its direction

Use **↑ / ↓** to choose a run and **Enter** to open it. **Page Up / Page Down** and **Home / End** work in the list and in long details. A selection follows the same run as other reviews finish. **Esc** goes back one level or closes the list.

![The Model policy review shows the selected model, thinking level, elapsed and queue time, token counts, estimated cost, task and final answer.](assets/detail.png)

- **Steer:** In a running review press **s**, type `Check whether the oldest queued job can starve.`, then press **Enter**. Pi queues the instruction for the child; it may finish before acting on it. **Esc** discards the draft.
- **Stop:** Press **x** on an active run. Check the ID, choose **Stop this run** and confirm. **Cancel** is selected by default. A queued child never starts; an active child is asked to abort. This does not undo a tool action or charge already incurred.
- **Wait:** Ask Pi to wait for the specific IDs. A wait timeout leaves the children running. If one review fails, check its failure category and retry only the work you actually need. A mixed batch can include successful results.

**Runs and runtime roles are temporary.** Tree navigation, switching sessions, reloading or quitting stops outstanding work and clears these handles. Opening old history does not restart anything. Pi may still store tool arguments (including role prompts and instructions) and returned text in the parent conversation. The extension writes no separate child transcript or run log.

## Which model runs a review?

By default, the child uses the parent's model, unless a role or task specifies one. Ask Pi to call `subagent_models` to see child candidates and supported thinking levels. It checks configured credentials, **not** permission or quota, and does not make a chat request. If the model is missing, check Pi's provider configuration rather than repeating launches.

`effort` describes the parent's task assessment (`fast`, `standard`, `deep`, `expert`). It never picks a model. With effort, specify an exact available `provider/id` **and** a supported `thinking` level on that task. There is no automatic substitution or thinking downgrade. Support for `max` does not rank model quality.

<details>
<summary>Tools, roles and limits</summary>

| Tool | What it does |
| --- | --- |
| `subagent` | Launch one `agent` + `task`, or parallel `tasks`. Wait by default; `detached: true` returns handles. |
| `subagent_models` | List up to 50 candidates with context and reference prices per million tokens. Filter by exact `provider`, page with `offset`. |
| `subagent_agents` | List roles, `define` a named role for this scope or `remove` a runtime role. No bundled roles. |
| `subagent_status` | Query `ids` or all retained runs, including partial output and usage. |
| `subagent_wait` | Wait for `ids` or the currently active set. `mode: "any"` returns on the first completion; the default is `"all"`. |
| `subagent_steer` | Send a `message` to a running `id`. |
| `subagent_stop` | Stop selected `ids`; **omitting IDs targets all active runs**. Model tools do not open confirmation dialogs. |

A single inline review looks like this:

```json
{
  "agent": { "name": "review", "systemPrompt": "Report one scheduling risk or say no issues found.", "tools": ["read"], "readOnly": true },
  "task": "Review src/runs.ts for starvation.",
  "label": "Queue fairness",
  "detached": true
}
```

Use the returned IDs as opaque strings. With `tasks`, set model, thinking, effort, label and timeout on each item. `cwd` is relative to the session directory, or to the batch directory for an item. It must resolve inside an allowed root. Explicit `tools: []` disables all child tools. Project context files require both a trusted project and `inheritProjectContext: true`.

Optional roles live in the Pi agent directory under `agents/*.md`, or in a trusted project's `.pi/agents/*.md` and `.agents/*.md`. Runtime definitions take precedence over project and user files. See [development notes](DEVELOPMENT.md) for the format and host policy.

Defaults: eight simultaneous children, 200 outstanding runs through the tools, 30 minutes per execution (including startup), one minute to launch, five minutes without activity, 200 turns, 1,000 tool starts, 100,000 task characters and 50,000 retained output characters per child. There is **no default dollar cap**. Costs are estimates from reported usage, not invoices. Model-facing tool text is limited to 50 KB or 2,000 lines. If clipped, query individual IDs or open the details. Provider truncation is a failure, not a successful preview.

</details>

## Good to know

- Only the main interactive TUI has the widget and menu. The tools also work in headless Pi. A detached child cannot outlive the hosting session.
- Upgrading from 0.1.0? `/subagent-status <id>` now preselects a row rather than bypassing the menu. Tool `details` are metadata, not a second copy of the answer. See [compatibility notes](CHANGELOG.md).
- Check your source with `pi list`. For a Git install, use `pi update git:github.com/EarthanLuo/subagent` or `pi remove git:github.com/EarthanLuo/subagent`. For a local install use `pi remove .` from the checkout.

[Design principles](PHILOSOPHY.md) · [Development and verification](DEVELOPMENT.md) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/EarthanLuo/subagent/issues)
