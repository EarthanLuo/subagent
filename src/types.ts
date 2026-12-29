export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type EffortLevel = "fast" | "standard" | "deep" | "expert";

export interface AgentProfile {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	excludeTools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	readOnly?: boolean;
	inheritProjectContext: boolean;
	source: "user" | "project" | "runtime" | "inline";
	filePath?: string;
}

export interface SubagentRequest {
	agent: string;
	task: string;
	cwd?: string;
	model?: string;
	thinking?: ThinkingLevel;
	effort?: EffortLevel;
	label?: string;
	timeoutMs?: number;
	/** Inline agent profile supplied by the parent instead of a registry lookup. */
	definition?: AgentProfile;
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
	effort?: EffortLevel;
	inheritProjectContext: boolean;
	parentModel?: ParentModel;
	parentThinking?: ThinkingLevel;
	projectTrusted?: boolean;
	allowedModels?: readonly string[];
	readOnly?: boolean;
	signal?: AbortSignal;
}

export interface SessionUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number | { total?: number };
}

export interface ChildMessage {
	role?: string;
	content?: string | Array<{ type?: string; text?: string }>;
	stopReason?: string;
	errorMessage?: string;
	usage?: SessionUsage;
}

export interface ChildSessionEvent {
	type?: string;
	message?: ChildMessage;
	toolName?: string;
	toolCallId?: string;
	assistantMessageEvent?: { type: string; delta?: string };
	error?: unknown;
}

export interface ChildSession {
	readonly sessionId: string;
	readonly messages: readonly ChildMessage[];
	readonly model?: string;
	readonly thinking?: ThinkingLevel;
	prompt(text: string): Promise<void>;
	steer?(text: string): Promise<void>;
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

export type RunPhase = "queued" | "opening" | "prompting" | "stopping" | "settling" | "settled";

export interface RunProgress {
	runId?: string;
	phase?: RunPhase;
	turns?: number;
	toolCalls?: number;
	usage?: RunUsage;
	index: number;
	agent: string;
	label?: string;
	effort?: EffortLevel;
	model?: string;
	thinking?: ThinkingLevel;
	status: "queued" | "running" | "completed" | "failed";
	currentTool?: string;
	output?: string;
	error?: string;
	durationMs?: number;
}

export type RunErrorKind = "validation" | "policy" | "budget" | "timeout" | "aborted" | "child" | "unknown";

export interface ChildRunResult {
	runId: string;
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
	effort?: EffortLevel;
	model?: string;
	thinking?: ThinkingLevel;
	errorKind?: RunErrorKind;
	outputTruncated?: boolean;
	aborted?: boolean;
	timedOut?: boolean;
}

export interface RunOptions {
	cwd: string;
	signal?: AbortSignal;
	parentModel?: ParentModel;
	parentThinking?: ThinkingLevel;
	projectTrusted?: boolean;
	onProgress?: (progress: RunProgress) => void;
	onUpdate?: (results: RunProgress[]) => void;
}

export interface RunHandle {
	id: string;
	request: SubagentRequest;
	progress: RunProgress;
	promise: Promise<ChildRunResult>;
	result?: ChildRunResult;
}

export interface RunStatus {
	runId: string;
	agent: string;
	label?: string;
	task: string;
	startedAt: number;
	queuedAt?: number;
	endedAt?: number;
	queueMs?: number;
	phase?: RunPhase;
	usage?: RunUsage;
	outputTruncated?: boolean;
	status: RunProgress["status"];
	effort?: EffortLevel;
	model?: string;
	thinking?: ThinkingLevel;
	currentTool?: string;
	output?: string;
	error?: string;
	errorKind?: RunErrorKind;
	turns?: number;
	toolCalls?: number;
	cost?: number;
	durationMs?: number;
}

export interface WaitOutcome {
	completed: ChildRunResult[];
	pending: string[];
	timedOut: boolean;
	cancelled?: boolean;
}
