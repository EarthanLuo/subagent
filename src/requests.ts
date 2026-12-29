import * as path from "node:path";
import { profileFromDefinition, type AgentDefinitionInput } from "./agents.ts";
import { effortTrace } from "./plan.ts";
import type { EffortLevel, RunHandle, SubagentRequest, ThinkingLevel } from "./types.ts";

export type AgentRef = string | AgentDefinitionInput;

export interface SubagentTaskParams {
	agent: AgentRef;
	task: string;
	cwd?: string;
	model?: string;
	thinking?: ThinkingLevel;
	effort?: EffortLevel;
	label?: string;
	timeoutMs?: number;
}

export interface SubagentParams {
	agent?: AgentRef;
	task?: string;
	tasks?: SubagentTaskParams[];
	cwd?: string;
	model?: string;
	thinking?: ThinkingLevel;
	effort?: EffortLevel;
	label?: string;
	timeoutMs?: number;
	detached?: boolean;
}

function requestFrom(agent: AgentRef, task: string, extras: Partial<SubagentRequest>): SubagentRequest {
	if (typeof agent === "string") return { agent, task, ...extras };
	const definition = profileFromDefinition(agent, "inline");
	return { ...extras, agent: definition.name, task, definition };
}

export function requestsFrom(params: SubagentParams, sessionCwd = process.cwd()): SubagentRequest[] {
	if (params.tasks !== undefined) {
		if (params.agent !== undefined || params.task !== undefined) {
			throw new Error("subagent: omit top-level agent and task when passing tasks.");
		}
		if (params.effort !== undefined) {
			throw new Error("subagent: pass effort on each tasks[] item; top-level effort is not allowed with tasks.");
		}
		if (!params.tasks.length) throw new Error("subagent: tasks must not be empty.");
		return params.tasks.map((task) => requestFrom(task.agent, task.task, {
			...(params.cwd || task.cwd ? { cwd: path.resolve(sessionCwd, params.cwd ?? ".", task.cwd ?? ".") } : {}),
			...(task.model !== undefined ? { model: task.model } : {}),
			...(task.thinking ? { thinking: task.thinking } : {}),
			...(task.effort !== undefined ? { effort: task.effort } : {}),
			...(task.label ? { label: task.label } : {}),
			...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
		}));
	}
	if (params.agent === undefined || params.task === undefined) throw new Error("subagent: pass agent and task, or a tasks array.");
	return [requestFrom(params.agent, params.task, {
		...(params.cwd ? { cwd: params.cwd } : {}),
		...(params.model !== undefined ? { model: params.model } : {}),
		...(params.thinking ? { thinking: params.thinking } : {}),
		...(params.effort !== undefined ? { effort: params.effort } : {}),
		...(params.label ? { label: params.label } : {}),
		...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
	})];
}

export function detachedRunSummary(handle: Pick<RunHandle, "id" | "request" | "progress">): { runId: string; index: number; agent: string; label?: string; effort?: EffortLevel; model?: string; thinking?: ThinkingLevel; status: RunHandle["progress"]["status"] } {
	return {
		runId: handle.id,
		index: handle.progress.index,
		agent: handle.request.agent,
		...(handle.request.label ? { label: handle.request.label } : {}),
		...effortTrace(handle.progress),
		status: handle.progress.status,
	};
}
