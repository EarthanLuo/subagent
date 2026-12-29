import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentProfile, EffortLevel, LaunchPlan, ParentModel, SubagentRequest, ThinkingLevel } from "./types.ts";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["fast", "standard", "deep", "expert"];
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Tools that can mutate the workspace or run arbitrary commands. */
export const MUTATING_TOOLS = ["bash", "powershell", "write", "edit", "apply_patch", "multi_edit"] as const;
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
export const MAX_TIMER_MS = 2_147_483_647;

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
	projectTrusted?: boolean;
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
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveCwd(inputCwd: string | undefined, parentCwd: string, allowedRoots: string[]): string {
	const absolute = path.resolve(parentCwd, inputCwd ?? ".");
	const candidate = realDirectory(absolute);
	// Reuse the same realpath observation for an identical root, never across launches.
	const roots = allowedRoots.map((root) => path.resolve(root) === absolute ? candidate : realRoot(root));
	if (!roots.some((root) => isInside(root, candidate))) {
		throw new PolicyError(`subagent: cwd '${candidate}' is outside allowed roots: ${roots.join(", ")}.`);
	}
	return candidate;
}

function effectiveModel(profile: AgentProfile, request: SubagentRequest, parentModel: ParentModel | undefined): string | undefined {
	const explicit = request.model ?? profile.model;
	return explicit ?? (parentModel ? `${parentModel.provider}/${parentModel.id}` : undefined);
}

export function modelAllowed(model: string, allowed: readonly string[]): boolean {
	return allowed.some((pattern) => pattern.endsWith("/*") ? model.startsWith(pattern.slice(0, -1)) : model === pattern);
}

export function asEffortLevel(value: unknown): EffortLevel | undefined {
	return EFFORT_LEVELS.includes(value as EffortLevel) ? value as EffortLevel : undefined;
}

/** Exact `provider/id` reference with no fuzzy matching or thinking suffix parsing. */
export function isExactModelRef(value: string): boolean {
	if (!value || value !== value.trim() || /\s/.test(value)) return false;
	const slash = value.indexOf("/");
	return slash > 0 && slash < value.length - 1;
}

export function effortTrace(request: { effort?: EffortLevel; model?: string; thinking?: ThinkingLevel }): { effort?: EffortLevel; model?: string; thinking?: ThinkingLevel } {
	return {
		...(request.effort ? { effort: request.effort } : {}),
		...(request.model ? { model: request.model } : {}),
		...(request.thinking ? { thinking: request.thinking } : {}),
	};
}

function validateEffortRequest(request: SubagentRequest): void {
	if (request.effort === undefined) return;
	if (!asEffortLevel(request.effort)) {
		throw new Error(`subagent: invalid effort '${String(request.effort)}'. Use fast, standard, deep or expert.`);
	}
	const missing: string[] = [];
	if (!request.model) missing.push("model (exact provider/id)");
	if (!request.thinking) missing.push("thinking");
	if (missing.length > 0) {
		throw new Error(`subagent: effort '${request.effort}' requires explicit ${missing.join(" and ")}; role defaults are not used. Call subagent_models to list available provider/id models and supported thinking levels.`);
	}
	if (!isExactModelRef(request.model!)) {
		throw new Error(`subagent: effort '${request.effort}' model '${request.model}' must be an exact complete provider/id. Call subagent_models to list available provider/id models.`);
	}
	if (!asThinkingLevel(request.thinking)) {
		throw new Error(`subagent: effort '${request.effort}' has invalid thinking '${String(request.thinking)}'. Use one of ${THINKING_LEVELS.join(", ")} from subagent_models.`);
	}
}

export function allowsTool(policy: Pick<LaunchPlan, "tools" | "excludeTools" | "readOnly">, name: string): boolean {
	return (!policy.readOnly || READ_TOOLS.has(name))
		&& (!policy.tools || policy.tools.includes(name))
		&& !policy.excludeTools?.includes(name.toLowerCase());
}

/** Reproducible policy decision. No filesystem, credentials, model lookup or session. */
export function decideLaunch(profile: AgentProfile, request: SubagentRequest, options: PlanOptions) {
	if (!request.task.trim()) throw new Error("subagent: task must not be empty.");
	if (options.maxTaskChars !== undefined && request.task.length > options.maxTaskChars) {
		throw new Error(`subagent: task is ${request.task.length} characters, over the limit of ${options.maxTaskChars}.`);
	}
	if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > MAX_TIMER_MS)) {
		throw new Error(`subagent: timeoutMs must be a positive integer up to ${MAX_TIMER_MS}.`);
	}
	validateEffortRequest(request);
	const model = request.model ?? profile.model;
	const thinking = request.thinking ?? profile.thinking;
	if (thinking !== undefined && !asThinkingLevel(thinking)) throw new Error("subagent: invalid thinking level.");
	if (model !== undefined && !model.trim()) throw new Error("subagent: model must not be empty.");
	const readOnly = Boolean(profile.readOnly || options.readOnly);
	const modelRef = effectiveModel(profile, request, options.parentModel);
	if (options.allowedModels?.length) {
		if (!modelRef) throw new PolicyError("subagent: model is not resolved and allowedModels is configured.");
		if (!modelAllowed(modelRef, options.allowedModels)) {
			throw new PolicyError(`subagent: model '${modelRef}' is not allowed. Allowed: ${options.allowedModels.join(", ")}.`);
		}
	}
	const excluded = new Set((profile.excludeTools ?? []).map((tool) => tool.toLowerCase()));
	if (profile.tools?.some((name) => /^[+-]/.test(name.trim()))) {
		throw new PolicyError("subagent: tools is an allowlist; SDK default-tool modifiers are not permitted.");
	}
	if (readOnly) for (const tool of MUTATING_TOOLS) excluded.add(tool);
	const toolPolicy = { readOnly, ...(excluded.size ? { excludeTools: [...excluded] } : {}) };
	const tools = profile.tools?.filter((name) => allowsTool(toolPolicy, name));
	return {
		...(model ? { model } : {}),
		...(thinking ? { thinking } : {}),
		...(request.effort ? { effort: request.effort } : {}),
		...toolPolicy,
		...(tools ? { tools } : {}),
		inheritProjectContext: profile.inheritProjectContext && options.projectTrusted !== false,
	};
}

/** Resolve paths at launch, independently of the pure policy decision. */
export function planRun(profile: AgentProfile, request: SubagentRequest, options: PlanOptions): LaunchPlan {
	const cwd = resolveCwd(request.cwd, options.cwd, options.allowedRoots ?? [options.cwd]);
	const decision = decideLaunch(profile, request, options);
	const plan: LaunchPlan = {
		...decision,
		agent: profile,
		request: { ...request, agent: profile.name, cwd },
		cwd,
		systemPrompt: profile.systemPrompt,
		projectTrusted: options.projectTrusted,
		allowedModels: options.allowedModels,
	};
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
	return THINKING_LEVELS.includes(value as ThinkingLevel) ? value as ThinkingLevel : undefined;
}
