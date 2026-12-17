import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentProfile, LaunchPlan, ParentModel, RunOptions, SubagentRequest, ThinkingLevel } from "./types.ts";

function resolveCwd(inputCwd: string | undefined, parentCwd: string): string {
	const resolved = path.resolve(parentCwd, inputCwd ?? ".");
	let stat: fs.Stats;
	try {
		stat = fs.statSync(resolved);
	} catch {
		throw new Error(`Working directory does not exist: ${resolved}`);
	}
	if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${resolved}`);
	return resolved;
}

/** Pure request planning: no process state, no SDK calls. */
export function planRun(profile: AgentProfile, request: SubagentRequest, options: Pick<RunOptions, "cwd" | "signal" | "parentModel" | "parentThinking">): LaunchPlan {
	if (!request.task.trim()) throw new Error("subagent: task must not be empty.");
	const cwd = resolveCwd(request.cwd, options.cwd);
	if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1)) {
		throw new Error("subagent: timeoutMs must be a positive integer.");
	}
	const model = request.model ?? profile.model;
	const thinking = request.thinking ?? profile.thinking;
	const plan: LaunchPlan = {
		agent: profile,
		request: { ...request, agent: profile.name, cwd },
		cwd,
		systemPrompt: profile.systemPrompt,
		inheritProjectContext: profile.inheritProjectContext,
	};
	if (profile.tools) plan.tools = [...profile.tools];
	if (profile.excludeTools) plan.excludeTools = [...profile.excludeTools];
	if (model) plan.model = model;
	if (thinking) plan.thinking = thinking;
	if (options.parentModel) plan.parentModel = options.parentModel;
	if (options.parentThinking) plan.parentThinking = options.parentThinking;
	if (options.signal) plan.signal = options.signal;
	return plan;
}

export function parentModelOf(value: { provider?: string; id?: string } | undefined): ParentModel | undefined {
	if (!value?.provider || !value.id) return undefined;
	return { provider: value.provider, id: value.id };
}

export function asThinkingLevel(value: unknown): ThinkingLevel | undefined {
	return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh"
		? value
		: undefined;
}
