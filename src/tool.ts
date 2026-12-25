import { Type } from "typebox";
import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefinitionInput } from "./agents.ts";
import { SubagentEngine } from "./engine.ts";
import { formatModelList } from "./models.ts";
import { asThinkingLevel, parentModelOf } from "./plan.ts";
import { detachedRunSummary, requestsFrom, type SubagentParams } from "./requests.ts";
import { registerSubagentTui } from "./tui.ts";
import type { ChildRunResult, RunProgress, RunStatus } from "./types.ts";

const THINKING_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_VALUES = ["fast", "standard", "deep", "expert"] as const;

const optionalString = (description: string) => Type.Optional(Type.String({ description }));
const labelSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Short display label for this child." }));
const thinkingSchema = Type.Optional(Type.String({ enum: [...THINKING_VALUES], description: "Thinking level; must be supported by the chosen model." }));
const effortSchema = Type.Optional(Type.String({ enum: [...EFFORT_VALUES], description: "Task tier chosen by the parent: fast lookup, standard regular dev, deep complex debugging, expert high-risk design. Requires exact model ('provider/id') and thinking." }));
const timeoutSchema = Type.Optional(Type.Integer({ minimum: 1, description: "Wall-clock timeout in milliseconds." }));
const idsSchema = Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Run ids; omitted means active runs for wait/stop." }));

const AGENT_DEFINITION = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 80, description: "Agent name." }),
	description: optionalString("What this agent is for."),
	systemPrompt: Type.String({ minLength: 1, description: "System prompt for the child." }),
	tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Tool allowlist." })),
	excludeTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Tool denylist." })),
	model: optionalString("Model reference (provider/id, optionally :thinking)."),
	thinking: thinkingSchema,
	readOnly: Type.Optional(Type.Boolean({ description: "Exclude mutating tools such as bash/write/edit." })),
	inheritProjectContext: Type.Optional(Type.Boolean({ description: "Load project context files into the child." })),
}, { additionalProperties: false });

const AGENT_REF = Type.Union([
	Type.String({ minLength: 1, description: "Registered agent name." }),
	AGENT_DEFINITION,
]);

const AGENTS_PARAMETERS = Type.Object({
	define: Type.Optional(AGENT_DEFINITION),
	remove: optionalString("Remove a runtime-defined agent by name."),
}, { additionalProperties: false });

const TASK_ITEM = Type.Object({
	agent: AGENT_REF,
	task: Type.String({ description: "Complete task for the child; it starts with fresh context." }),
	cwd: optionalString("Working directory for this child; defaults to the call cwd."),
	model: optionalString("Model reference (provider/id, optionally :thinking)."),
	thinking: thinkingSchema,
	effort: effortSchema,
	label: labelSchema,
	timeoutMs: timeoutSchema,
}, { additionalProperties: false });

const PARAMETERS = Type.Object({
	agent: Type.Optional(AGENT_REF),
	task: optionalString("Task for the child; omit when passing tasks."),
	tasks: Type.Optional(Type.Array(TASK_ITEM, { minItems: 1, description: "Launch several children in parallel; set effort on each task, not at the top level." })),
	cwd: optionalString("Base working directory; defaults to the session cwd."),
	model: optionalString("Model reference (provider/id, optionally :thinking)."),
	thinking: thinkingSchema,
	effort: effortSchema,
	label: labelSchema,
	timeoutMs: timeoutSchema,
	detached: Type.Optional(Type.Boolean({ description: "Return run ids immediately instead of waiting; use the run control tools afterwards." })),
}, { additionalProperties: false });

const MODELS_PARAMETERS = Type.Object({
	provider: optionalString("Exact provider id filter."),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based result offset for paging (max 50 models per page)." })),
}, { additionalProperties: false });

const WAIT_PARAMETERS = Type.Object({
	ids: idsSchema,
	mode: Type.Optional(Type.String({ enum: ["all", "any"], description: "Wait for all selected runs (default) or any one." })),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum wait time in milliseconds." })),
}, { additionalProperties: false });

const STATUS_PARAMETERS = Type.Object({
	ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
}, { additionalProperties: false });

const STEER_PARAMETERS = Type.Object({
	id: Type.String({ minLength: 1, description: "Running child run id." }),
	message: Type.String({ minLength: 1, description: "Instruction to steer the child with." }),
}, { additionalProperties: false });

const STOP_PARAMETERS = Type.Object({
	ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Run ids; omit to stop all active runs." })),
	reason: optionalString("Short reason shown in the stopped run error."),
}, { additionalProperties: false });

function progressText(states: readonly RunProgress[]): string {
	if (states.length === 0) return "Starting subagent...";
	return states.map((state) => {
		const name = state.label ?? state.agent;
		const detail = state.status === "running"
			? state.currentTool ? `running (${state.currentTool})` : "running"
			: state.status;
		return `${state.index + 1}. ${name}: ${detail}`;
	}).join("\n");
}

function resultText(results: readonly ChildRunResult[]): string {
	if (results.length === 1) {
		const result = results[0]!;
		return result.exitCode === 0 ? result.output : `Error: ${result.error ?? "Subagent failed."}\n\n${result.output}`.trim();
	}
	return results.map((result, index) => {
		const name = result.label ?? result.agent;
		const body = result.exitCode === 0 ? result.output : `Error: ${result.error ?? "Subagent failed."}\n\n${result.output}`.trim();
		return `## ${index + 1}. ${name} (${result.exitCode === 0 ? "completed" : "failed"})\n\n${body}`;
	}).join("\n\n");
}

function statusText(runs: readonly RunStatus[]): string {
	if (runs.length === 0) return "No retained runs.";
	return runs.map((run) => {
		const name = run.label ?? run.agent;
		const bits = [run.runId, name, run.status];
		if (run.effort) bits.push(`effort:${run.effort}`);
		if (run.model) bits.push(`model:${run.model}`);
		if (run.thinking) bits.push(`thinking:${run.thinking}`);
		if (run.currentTool) bits.push(`tool:${run.currentTool}`);
		if (run.durationMs !== undefined) bits.push(`${run.durationMs}ms`);
		if (run.error) bits.push(`error:${run.error}`);
		const line = bits.join(" · ");
		return run.output ? `${line}\n  output: ${run.output.slice(0, 500)}` : line;
	}).join("\n");
}

function errorResult(error: unknown) {
	return {
		content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
		details: { results: [] },
		isError: true,
	};
}

export function registerSubagentTool(pi: ExtensionAPI, engine = new SubagentEngine()): void {
	const register = (tool: unknown): void => pi.registerTool(tool as any);

	register({
		name: "subagent",
		label: "Subagent",
		description: "Launch child agents on focused tasks. agent is a registered name or inline { name, systemPrompt, tools?, model?, thinking?, readOnly?, inheritProjectContext? }. Blocks by default; detached:true returns run ids for wait/status/steer/stop.",
		promptSnippet: "Launch child agents on focused tasks (single or parallel)",
		promptGuidelines: [
			"Use subagent for focused parallel or delegated work; define roles at runtime with subagent_agents({ define }) or pass inline agent definitions when needed.",
			"For adaptive orchestration, launch with detached:true and compose with subagent_wait, subagent_status, subagent_steer and subagent_stop instead of fixed flows.",
			"For effort tasks, call subagent_models on demand for real candidates, choose effort/model/thinking yourself, pass exact provider/id + thinking, and do not treat max support as strength.",
		],
		parameters: PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback | undefined, ctx: ExtensionToolContext) {
			try {
				const params = rawParams as unknown as SubagentParams;
				const requests = requestsFrom(params);
				const baseCwd = params.cwd ?? ctx.cwd;
				const parentModel = parentModelOf(ctx.model);
				const parentThinking = asThinkingLevel(ctx.thinkingLevel);
				const baseOptions = {
					cwd: baseCwd,
					...(signal ? { signal } : {}),
					...(parentModel ? { parentModel } : {}),
					...(parentThinking ? { parentThinking } : {}),
				};
				if (params.detached) {
					const handles = engine.startMany(requests, baseOptions);
					const runIds = handles.map((handle) => handle.id);
					const lines = handles.map((handle) => {
						const trace = handle.request.effort ? ` [${handle.request.effort} ${handle.request.model ?? "-"} thinking:${handle.request.thinking ?? "-"}]` : "";
						return `${handle.id}: ${handle.request.label ?? handle.request.agent}${trace}`;
					});
					return {
						content: [{ type: "text", text: `Started ${handles.length} subagent run${handles.length === 1 ? "" : "s"}:\n${lines.join("\n")}` }],
						details: { runIds, runs: handles.map(detachedRunSummary), results: [] },
					};
				}
				const results = await engine.runMany(requests, {
					...baseOptions,
					concurrency: requests.length,
					onUpdate: (states) => {
						onUpdate?.({
							content: [{ type: "text", text: progressText(states) }],
							details: { results: states },
						});
					},
				});
				const allFailed = results.every((result) => result.exitCode !== 0);
				return {
					content: [{ type: "text", text: resultText(results) }],
					details: { runIds: results.map((result) => result.runId), results },
					...(allFailed ? { isError: true } : {}),
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	register({
		name: "subagent_models",
		label: "Subagent Models",
		description: "Read-only list of chat models currently available to child subagents: provider/id, supported thinking levels, context window and $in/$out per 1M. Exact provider filter and offset paging (max 50/page). Shows configured credentials only, not permission/quota; real access is checked on the first request. No keys, URLs or chat requests.",
		promptSnippet: "List available child models with thinking levels and reference prices",
		promptGuidelines: [
			"Use subagent_models on demand for real candidates. The list reflects configured credentials only; permission and quota are checked on the first request, so do not probe repeatedly.",
		],
		parameters: MODELS_PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown, signal: AbortSignal | undefined) {
			try {
				const params = rawParams as { provider?: string; offset?: number };
				if (params.provider !== undefined && !params.provider.trim()) {
					throw new Error("subagent_models: provider must be a non-empty exact provider id.");
				}
				const page = await engine.listModels({
					...(params.provider !== undefined ? { provider: params.provider } : {}),
					...(params.offset !== undefined ? { offset: params.offset } : {}),
					...(signal ? { signal } : {}),
				});
				const formatted = formatModelList(page, {
					...(params.provider !== undefined ? { provider: params.provider } : {}),
				});
				return {
					content: [{ type: "text", text: formatted.text }],
					details: formatted.details,
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	register({
		name: "subagent_agents",
		label: "Subagent Agents",
		description: "List available agents, define a named agent for this session, or remove a runtime-defined agent. This extension ships no default agents; the parent defines its own with define { name, systemPrompt, tools?, model?, thinking?, readOnly?, inheritProjectContext? }.",
		promptSnippet: "List, define or remove runtime agents for subagent launches",
		promptGuidelines: [
			"This extension ships no default agents; define only the roles the task needs with subagent_agents({ define }).",
		],
		parameters: AGENTS_PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown, _signal: AbortSignal | undefined, _onUpdate: AgentToolUpdateCallback | undefined, ctx: ExtensionToolContext) {
			try {
				const params = rawParams as { define?: AgentDefinitionInput; remove?: string };
				if (params.define !== undefined && params.remove !== undefined) {
					throw new Error("subagent_agents: pass either define or remove, not both.");
				}
				if (params.define !== undefined) {
					const profile = engine.defineAgent(params.define);
					return {
						content: [{ type: "text", text: `Defined agent '${profile.name}'.` }],
						details: { agent: profile },
					};
				}
				if (params.remove !== undefined) {
					if (!engine.removeAgent(params.remove)) throw new Error(`No runtime-defined agent '${params.remove}'.`);
					return {
						content: [{ type: "text", text: `Removed agent '${params.remove}'.` }],
						details: { removed: params.remove },
					};
				}
				const agents = engine.registry.list(ctx.cwd);
				const text = agents.length === 0
					? "No agents defined. Use subagent_agents({ define: { name, systemPrompt, ... } }) or pass an inline agent definition to subagent."
					: agents.map((agent) => `${agent.name} (${agent.source})${agent.description ? `: ${agent.description}` : ""}`).join("\n");
				return {
					content: [{ type: "text", text }],
					details: { agents: agents.map((agent) => ({ name: agent.name, description: agent.description, source: agent.source })) },
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	register({
		name: "subagent_wait",
		label: "Subagent Wait",
		description: "Wait for selected runs (or all active runs) to finish; mode any returns when the first finishes. A timeout returns pending ids without stopping the runs.",
		promptSnippet: "Wait for subagent runs to finish (all, any or with timeout)",
		promptGuidelines: [
			"Use subagent_wait only when the current turn needs the result; mode any returns as soon as the first selected run settles.",
		],
		parameters: WAIT_PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown, signal: AbortSignal | undefined) {
			try {
				const params = rawParams as { ids?: string[]; mode?: "all" | "any"; timeoutMs?: number };
				const outcome = await engine.wait(params.ids, {
					mode: params.mode,
					timeoutMs: params.timeoutMs,
					...(signal ? { signal } : {}),
				});
				const parts: string[] = [];
				if (outcome.completed.length > 0) parts.push(resultText(outcome.completed));
				if (outcome.pending.length > 0) parts.push(`${outcome.timedOut ? "Wait timed out; still running" : "Still running"}: ${outcome.pending.join(", ")}`);
				if (outcome.cancelled) parts.push("Wait cancelled; runs continue.");
				if (parts.length === 0) parts.push("No matching active runs.");
				return {
					content: [{ type: "text", text: parts.join("\n\n") }],
					details: outcome,
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	register({
		name: "subagent_status",
		label: "Subagent Status",
		description: "Show in-memory state, current tool and partial output for run ids, or every retained run when ids is omitted.",
		promptSnippet: "Show retained subagent runs, current tools and partial output",
		parameters: STATUS_PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown) {
			try {
				const params = rawParams as { ids?: string[] };
				const runs = engine.status(params.ids);
				return {
					content: [{ type: "text", text: statusText(runs) }],
					details: { runs },
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	register({
		name: "subagent_steer",
		label: "Subagent Steer",
		description: "Send a steering message to a running child so it can adjust before finishing.",
		promptSnippet: "Send steering instructions to a running subagent",
		parameters: STEER_PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown) {
			try {
				const params = rawParams as { id: string; message: string };
				await engine.steer(params.id, params.message);
				return {
					content: [{ type: "text", text: `Steering message sent to ${params.id}.` }],
					details: { runIds: [params.id] },
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	register({
		name: "subagent_stop",
		label: "Subagent Stop",
		description: "Stop selected runs, or every active run when ids is omitted.",
		promptSnippet: "Stop selected subagent runs or all active runs",
		parameters: STOP_PARAMETERS,
		async execute(_toolCallId: string, rawParams: unknown) {
			try {
				const params = rawParams as { ids?: string[]; reason?: string };
				const runs = engine.stop(params.ids, params.reason);
				const names = runs.map((run) => `${run.runId} (${run.label ?? run.agent})`);
				return {
					content: [{ type: "text", text: names.length ? `Stop requested for: ${names.join(", ")}` : "No active runs to stop." }],
					details: { runIds: runs.map((run) => run.runId), runs },
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	});

	registerSubagentTui(pi, engine);

	pi.on("session_shutdown", async () => {
		await engine.dispose();
	});
}
