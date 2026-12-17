import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SubagentEngine } from "./engine.ts";
import { asThinkingLevel, parentModelOf } from "./plan.ts";
import type { ChildRunResult, RunProgress, SubagentRequest, ThinkingLevel } from "./types.ts";

const THINKING_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const optionalString = (description: string) => Type.Optional(Type.String({ description }));
const labelSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Short display label for this child." }));
const thinkingSchema = Type.Optional(Type.String({ enum: [...THINKING_VALUES], description: "Thinking level override." }));
const timeoutSchema = Type.Optional(Type.Integer({ minimum: 1, description: "Wall-clock timeout in milliseconds." }));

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

export function registerSubagentTool(pi: ExtensionAPI, engine = new SubagentEngine()): void {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Launch one or more child agents on focused tasks. Foreground runs finish before returning; pass tasks to run children in parallel.",
		parameters: PARAMETERS,
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx: ExtensionToolContext) {
			try {
				const params = rawParams as unknown as SubagentParams;
				const requests = requestsFrom(params);
				const baseCwd = params.cwd ?? ctx.cwd;
				const parentModel = parentModelOf(ctx.model);
				const parentThinking = asThinkingLevel(ctx.thinkingLevel);
				const results = await engine.runMany(requests, {
					cwd: baseCwd,
					...(signal ? { signal } : {}),
					...(parentModel ? { parentModel } : {}),
					...(parentThinking ? { parentThinking } : {}),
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
					details: { results },
					...(allFailed ? { isError: true } : {}),
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: { results: [] },
					isError: true,
				};
			}
		},
	} as any);
	pi.on("session_shutdown", async () => {
		await engine.dispose();
	});
}
