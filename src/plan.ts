import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentProfile, LaunchPlan, ParentModel, SubagentRequest, ThinkingLevel } from "./types.ts";

/** Tools that can mutate the workspace or run arbitrary commands. */
export const MUTATING_TOOLS = ["bash", "write", "edit", "apply_patch", "multi_edit"] as const;

export class PolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PolicyError";
	}
}

export interface PlanOptions {
	cwd: string;
	signal?: AbortSignal;
	parentModel?: ParentModel;
	parentThinking?: ThinkingLevel;
	allowedRoots?: string[];
	allowedModels?: string[];
	maxTaskChars?: number;
	readOnly?: boolean;
}

function realDirectory(input: string): string {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(input);
	} catch {
		throw new Error(`Working directory does not exist: ${input}`);
	}
	if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${input}`);
	return fs.realpathSync(input);
}

function realRoot(input: string): string {
	const resolved = path.resolve(input);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function resolveCwd(inputCwd: string | undefined, parentCwd: string, allowedRoots: string[]): string {
	const candidate = realDirectory(path.resolve(parentCwd, inputCwd ?? "."));
	const roots = allowedRoots.map(realRoot);
	if (!roots.some((root) => isInside(root, candidate))) {
		throw new PolicyError(`subagent: cwd '${candidate}' is outside allowed roots: ${roots.join(", ")}.`);
	}
	return candidate;
}

function effectiveModel(profile: AgentProfile, request: SubagentRequest, parentModel: ParentModel | undefined): string | undefined {
	const explicit = request.model ?? profile.model;
	return explicit ?? (parentModel ? `${parentModel.provider}/${parentModel.id}` : undefined);
}

function modelAllowed(model: string, allowed: readonly string[]): boolean {
	return allowed.some((pattern) => pattern.endsWith("/*") ? model.startsWith(pattern.slice(0, -1)) : model === pattern);
}

/** Pure request planning: no process state, no SDK calls. */
export function planRun(profile: AgentProfile, request: SubagentRequest, options: PlanOptions): LaunchPlan {
	if (!request.task.trim()) throw new Error("subagent: task must not be empty.");
	if (options.maxTaskChars !== undefined && request.task.length > options.maxTaskChars) {
		throw new Error(`subagent: task is ${request.task.length} characters, over the limit of ${options.maxTaskChars}.`);
	}
	if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1)) {
		throw new Error("subagent: timeoutMs must be a positive integer.");
	}
	const cwd = resolveCwd(request.cwd, options.cwd, options.allowedRoots ?? [options.cwd]);
	const model = request.model ?? profile.model;
	const thinking = request.thinking ?? profile.thinking;
	const readOnly = Boolean(profile.readOnly || options.readOnly);
	const modelRef = effectiveModel(profile, request, options.parentModel);
	if (options.allowedModels?.length) {
		if (!modelRef) throw new PolicyError("subagent: model is not resolved and allowedModels is configured.");
		if (!modelAllowed(modelRef, options.allowedModels)) {
			throw new PolicyError(`subagent: model '${modelRef}' is not allowed. Allowed: ${options.allowedModels.join(", ")}.`);
		}
	}
	const excluded = new Set((profile.excludeTools ?? []).map((tool) => tool.toLowerCase()));
	let tools = profile.tools ? [...profile.tools] : undefined;
	if (readOnly) {
		for (const tool of MUTATING_TOOLS) excluded.add(tool);
		if (tools) tools = tools.filter((tool) => !excluded.has(tool.toLowerCase()));
	}
	const plan: LaunchPlan = {
		agent: profile,
		request: { ...request, agent: profile.name, cwd },
		cwd,
		systemPrompt: profile.systemPrompt,
		inheritProjectContext: profile.inheritProjectContext,
	};
	if (tools?.length) plan.tools = tools;
	if (excluded.size > 0) plan.excludeTools = [...excluded];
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
