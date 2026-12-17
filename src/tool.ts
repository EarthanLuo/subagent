import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SubagentEngine } from "./engine.ts";
import { asThinkingLevel, parentModelOf } from "./plan.ts";
import type { ChildRunResult, RunProgress, RunStatus, SubagentRequest, ThinkingLevel } from "./types.ts";

const THINKING_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const optionalString = (description: string) => Type.Optional(Type.String({ description }));
const labelSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Short display label for this child." }));
const thinkingSchema = Type.Optional(Type.String({ enum: [...THINKING_VALUES], description: "Thinking level override." }));
const timeoutSchema = Type.Optional(Type.Integer({ minimum: 1, description: "Wall-clock timeout in milliseconds." }));
const idsSchema = Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Run ids; omitted means active runs for wait/stop." }));

const TASK_ITEM = Type.Object({
	agent: Type.String({ description: "Agent name to launch." }),
	task: Type.String({ description: "Complete task for the child; it starts with fresh context." }),
	cwd: optionalString("Working directory for this child; defaults to the call cwd."),
	model: optionalString("Model reference (provider/id, optionally :thinking)."),
	thinking: thinkingSchema,
	label: labelSchema,
	timeoutMs: timeoutSchema,
}, { additionalProperties: false });

const PARAMETERS = Type.Object({
	agent: optionalString("Agent name; omit when passing tasks."),
	task: optionalString("Task for the child; omit when passing tasks."),
	tasks: Type.Optional(Type.Array(TASK_ITEM, { minItems: 1, description: "Launch several children in parallel." })),
	cwd: optionalString("Base working directory; defaults to the session cwd."),
	model: optionalString("Model reference for the child (provider/id, optionally :thinking)."),
	thinking: thinkingSchema,
	label: labelSchema,
	timeoutMs: timeoutSchema,
	detached: Type.Optional(Type.Boolean({ description: "Return run ids immediately instead of waiting; use the run control tools afterwards." })),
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

interface SubagentParams {
	agent?: string;
	task?: string;
	tasks?: Array<{ agent: string; task: string; cwd?: string; model?: string; thinking?: ThinkingLevel; label?: string; timeoutMs?: number }>;
	cwd?: string;
	model?: string;
	thinking?: ThinkingLevel;
	label?: string;
	timeoutMs?: number;
	detached?: boolean;
}

function requestsFrom(params: SubagentParams): SubagentRequest[] {
	if (params.tasks !== undefined) {
		if (params.agent !== undefined || params.task !== undefined) {
			throw new Error("subagent: omit top-level agent and task when passing tasks.");
		}
		return params.tasks.map((task) => ({
			agent: task.agent,
			task: task.task,
			...(task.cwd ? { cwd: task.cwd } : {}),
			...(task.model ? { model: task.model } : {}),
			...(task.thinking ? { thinking: task.thinking } : {}),
			...(task.label ? { label: task.label } : {}),
			...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
		}));
	}
	if (!params.agent || !params.task) throw new Error("subagent: pass agent and task, or a tasks array.");
	return [{
		agent: params.agent,
		task: params.task,
		...(params.cwd ? { cwd: params.cwd } : {}),
		...(params.model ? { model: params.model } : {}),
		...(params.thinking ? { thinking: params.thinking } : {}),
		...(params.label ? { label: params.label } : {}),
		...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
	}];
}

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
		description: "Launch child agents on focused tasks. Blocks for the result by default; pass detached:true to return run ids immediately, then wait/status/steer/stop as needed.",
		parameters: PARAMETERS,
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx: ExtensionToolContext) {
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
					const lines = handles.map((handle) => `${handle.id}: ${handle.request.label ?? handle.request.agent}`);
					return {
						content: [{ type: "text", text: `Started ${handles.length} subagent run${handles.length === 1 ? "" : "s"}:\n${lines.join("\n")}` }],
						details: { runIds, results: [] },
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
		name: "subagent_wait",
		label: "Subagent Wait",
		description: "Wait for selected runs (or all active runs) to finish; mode any returns when the first finishes. A timeout returns pending ids without stopping the runs.",
		parameters: WAIT_PARAMETERS,
		async execute(_toolCallId, rawParams, signal) {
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
		parameters: STATUS_PARAMETERS,
		async execute(_toolCallId, rawParams) {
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
		parameters: STEER_PARAMETERS,
		async execute(_toolCallId, rawParams) {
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
		parameters: STOP_PARAMETERS,
		async execute(_toolCallId, rawParams) {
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

	pi.on("session_shutdown", async () => {
		await engine.dispose();
	});
}
