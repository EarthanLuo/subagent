export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface AgentProfile {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	excludeTools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	inheritProjectContext: boolean;
	source: "builtin" | "user" | "project";
	filePath?: string;
}

export interface SubagentRequest {
	agent: string;
	task: string;
	cwd?: string;
	model?: string;
	thinking?: ThinkingLevel;
	label?: string;
	timeoutMs?: number;
}

export interface ParentModel {
	provider: string;
	id: string;
}

export interface LaunchPlan {
	agent: AgentProfile;
	request: SubagentRequest;
	cwd: string;
	systemPrompt: string;
	tools?: string[];
	excludeTools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	inheritProjectContext: boolean;
	parentModel?: ParentModel;
	parentThinking?: ThinkingLevel;
	signal?: AbortSignal;
}

export interface SessionUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
}

export interface ChildMessage {
	role?: string;
	content?: string | Array<{ type?: string; text?: string }>;
	stopReason?: string;
	errorMessage?: string;
	usage?: SessionUsage & { cost?: number | { total?: number } };
}

export interface ChildSessionEvent {
	type?: string;
	message?: ChildMessage;
	toolName?: string;
	error?: unknown;
}

export interface ChildSession {
	readonly sessionId: string;
	readonly messages: readonly ChildMessage[];
	prompt(text: string): Promise<void>;
	subscribe(listener: (event: ChildSessionEvent) => void): () => void;
	abort(): Promise<void>;
	dispose(): Promise<void> | void;
}

export interface SessionHost {
	open(plan: LaunchPlan): Promise<ChildSession>;
	disposeAll?(): Promise<void>;
}

export interface RunUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface RunProgress {
	index: number;
	agent: string;
	label?: string;
	status: "running" | "completed" | "failed";
	currentTool?: string;
	output?: string;
	error?: string;
	durationMs?: number;
}

export interface ChildRunResult {
	index: number;
	agent: string;
	task: string;
	label?: string;
	sessionId?: string;
	exitCode: number;
	output: string;
	error?: string;
	usage: RunUsage;
	turns: number;
	toolCalls: number;
	durationMs: number;
	aborted?: boolean;
	timedOut?: boolean;
}

export interface RunOptions {
	cwd: string;
	signal?: AbortSignal;
	parentModel?: ParentModel;
	parentThinking?: ThinkingLevel;
	onProgress?: (progress: RunProgress) => void;
	onUpdate?: (results: RunProgress[]) => void;
}
