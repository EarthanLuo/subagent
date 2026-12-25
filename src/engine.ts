import { AgentRegistry, profileFromDefinition, type AgentDefinitionInput, type AgentRegistryOptions } from "./agents.ts";
import {
	listAvailableModels,
	loadPiAiThinkingLevels,
	type ModelListPage,
	type ModelRuntimeLike,
	type SupportedThinkingLevels,
} from "./models.ts";
import { PiSessionHost, getChildModelRuntime } from "./pi-host.ts";
import { effortTrace, planRun, PolicyError } from "./plan.ts";
import type {
	AgentProfile,
	ChildMessage,
	ChildRunResult,
	ChildSession,
	ChildSessionEvent,
	RunErrorKind,
	RunHandle,
	RunOptions,
	RunProgress,
	RunStatus,
	RunUsage,
	SessionHost,
	SessionUsage,
	SubagentRequest,
	WaitOutcome,
} from "./types.ts";

function emptyUsage(): RunUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function messageText(message: ChildMessage | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
}

function costValue(cost: SessionUsage["cost"] | { total?: number } | undefined): number {
	if (typeof cost === "number") return Number.isFinite(cost) ? cost : 0;
	if (cost && typeof cost === "object" && typeof cost.total === "number") return cost.total;
	return 0;
}

function addUsage(total: RunUsage, usage: SessionUsage | undefined): void {
	if (!usage) return;
	total.input += usage.input ?? 0;
	total.output += usage.output ?? 0;
	total.cacheRead += usage.cacheRead ?? 0;
	total.cacheWrite += usage.cacheWrite ?? 0;
	total.cost += costValue(usage.cost);
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Subagent run was aborted.");
}

function finalAssistantText(messages: readonly ChildMessage[]): string {
	const last = [...messages].reverse().find((message) => message.role === "assistant");
	return last ? messageText(last) : "";
}

function terminalError(messages: readonly ChildMessage[]): string | undefined {
	const last = [...messages].reverse().find((message) => message.role === "assistant");
	if (!last) return undefined;
	if (last.errorMessage) return last.errorMessage;
	if (last.stopReason === "length") return "Subagent response was truncated (stop reason 'length').";
	if (last.stopReason === "error" || last.stopReason === "aborted") return `Subagent ended with stop reason '${last.stopReason}'.`;
	return undefined;
}

function capText(text: string, max: number): { text: string; truncated: boolean } {
	if (text.length <= max) return { text, truncated: false };
	return {
		text: `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`,
		truncated: true,
	};
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 60 * 1000;
const DEFAULT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CONCURRENT_RUNS = 8;
const DEFAULT_MAX_TASK_CHARS = 100_000;
const DEFAULT_MAX_OUTPUT_CHARS = 50_000;
const DEFAULT_MAX_TURNS = 200;
const DEFAULT_MAX_TOOL_CALLS = 1000;
const MAX_RETAINED_RUNS = 200;

function positive(value: number | undefined, fallback: number, name: string, integer = false): number {
	const resolved = value ?? fallback;
	if (!Number.isFinite(resolved) || resolved <= 0 || (integer && !Number.isInteger(resolved))) {
		throw new Error(`${name} must be a positive${integer ? " integer" : " number"}.`);
	}
	return resolved;
}

interface InternalRunHandle extends RunHandle {
	index: number;
	options: RunOptions;
	controller: AbortController;
	resolve: (result: ChildRunResult) => void;
	started: boolean;
	startedAt: number;
	session?: ChildSession;
	cancel(reason?: string | Error): void;
}

async function raceWithTimeout(work: Promise<unknown>, timeoutMs: number, signal?: AbortSignal): Promise<"done" | "timeout" | "cancelled"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	const cancelled = new Promise<"cancelled">((resolve) => {
		if (!signal) return;
		onAbort = () => resolve("cancelled");
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([work.then(() => "done" as const), timeout, cancelled]);
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

export interface SubagentEngineOptions {
	registry?: AgentRegistry;
	registryOptions?: AgentRegistryOptions;
	host?: SessionHost;
	/** Default wall-clock timeout per child; override per request with timeoutMs. */
	timeoutMs?: number;
	launchTimeoutMs?: number;
	stallTimeoutMs?: number;
	maxConcurrentRuns?: number;
	maxTaskChars?: number;
	maxOutputChars?: number;
	maxTurns?: number;
	maxToolCalls?: number;
	maxCost?: number;
	/** Host policy, not exposed as tool input. Defaults to each call's cwd. */
	allowedRoots?: string[];
	allowedModels?: string[];
	/** Force every child to exclude mutating tools. */
	readOnly?: boolean;
	/** Embedding/test seam; defaults to PiSessionHost's shared child ModelRuntime. */
	modelRuntime?: () => Promise<ModelRuntimeLike>;
	/** Embedding/test seam; defaults to Pi's getSupportedThinkingLevels. */
	supportedThinkingLevels?: SupportedThinkingLevels;
}

export interface WaitOptions {
	mode?: "all" | "any";
	timeoutMs?: number;
	signal?: AbortSignal;
}

/**
 * Minimal dynamic subagent runtime. One request maps to one child session;
 * the parent composes orchestration by starting, waiting, inspecting,
 * steering and stopping runs through in-memory handles.
 */
export class SubagentEngine {
	readonly registry: AgentRegistry;
	private readonly host: SessionHost;
	private readonly timeoutMs: number;
	private readonly launchTimeoutMs: number;
	private readonly stallTimeoutMs: number;
	private readonly maxConcurrentRuns: number;
	private readonly maxTaskChars: number;
	private readonly maxOutputChars: number;
	private readonly maxTurns: number;
	private readonly maxToolCalls: number;
	private readonly maxCost: number | undefined;
	private readonly allowedRoots: string[] | undefined;
	private readonly allowedModels: string[] | undefined;
	private readonly readOnly: boolean;
	private readonly modelRuntime: (() => Promise<ModelRuntimeLike>) | undefined;
	private readonly supportedThinkingLevels: SupportedThinkingLevels | undefined;
	private readonly runs = new Map<string, InternalRunHandle>();
	private readonly queue: InternalRunHandle[] = [];
	private active = 0;
	private sequence = 0;

	constructor(options: SubagentEngineOptions = {}) {
		this.registry = options.registry ?? new AgentRegistry(options.registryOptions);
		this.host = options.host ?? new PiSessionHost();
		this.timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
		this.launchTimeoutMs = positive(options.launchTimeoutMs, DEFAULT_LAUNCH_TIMEOUT_MS, "launchTimeoutMs");
		this.stallTimeoutMs = positive(options.stallTimeoutMs, DEFAULT_STALL_TIMEOUT_MS, "stallTimeoutMs");
		this.maxConcurrentRuns = positive(options.maxConcurrentRuns, DEFAULT_MAX_CONCURRENT_RUNS, "maxConcurrentRuns", true);
		this.maxTaskChars = positive(options.maxTaskChars, DEFAULT_MAX_TASK_CHARS, "maxTaskChars", true);
		this.maxOutputChars = positive(options.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS, "maxOutputChars", true);
		this.maxTurns = positive(options.maxTurns, DEFAULT_MAX_TURNS, "maxTurns", true);
		this.maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
		if (!Number.isInteger(this.maxToolCalls) || this.maxToolCalls < 0) throw new Error("maxToolCalls must be a non-negative integer.");
		if (options.maxCost !== undefined) positive(options.maxCost, 0, "maxCost");
		this.maxCost = options.maxCost;
		this.allowedRoots = options.allowedRoots;
		this.allowedModels = options.allowedModels;
		this.readOnly = options.readOnly === true;
		this.modelRuntime = options.modelRuntime;
		this.supportedThinkingLevels = options.supportedThinkingLevels;
	}

	/** List current credential-ready chat models from the child runtime, filtered by allowedModels. */
	async listModels(options: { provider?: string; offset?: number; signal?: AbortSignal } = {}): Promise<ModelListPage> {
		let runtime: ModelRuntimeLike;
		try {
			runtime = await (this.modelRuntime ? this.modelRuntime() : getChildModelRuntime());
		} catch (error) {
			if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error("subagent_models: aborted.");
			void error;
			throw new Error("subagent_models: failed to initialize the child model runtime; check Pi configuration and retry. Credential details are not included.");
		}
		let supported: SupportedThinkingLevels;
		if (this.supportedThinkingLevels) {
			supported = this.supportedThinkingLevels;
		} else {
			try {
				supported = await loadPiAiThinkingLevels();
			} catch (error) {
				if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error("subagent_models: aborted.");
				void error;
				throw new Error("subagent_models: failed to initialize Pi thinking-level support; check Pi installation and retry. Credential details are not included.");
			}
		}
		return listAvailableModels(runtime, supported, {
			...(options.provider !== undefined ? { provider: options.provider } : {}),
			...(options.offset !== undefined ? { offset: options.offset } : {}),
			...(options.signal ? { signal: options.signal } : {}),
			...(this.allowedModels?.length ? { allowedModels: this.allowedModels } : {}),
		});
	}

	/** Register a named agent in this engine's memory for later launches. */
	defineAgent(input: AgentDefinitionInput): AgentProfile {
		const profile = profileFromDefinition(input, "runtime");
		this.registry.define(profile);
		return profile;
	}

	removeAgent(name: string): boolean {
		return this.registry.remove(name);
	}

	/** Start a child and return immediately; await handle.promise or use wait(). */
	start(request: SubagentRequest, options: RunOptions, index = 0): RunHandle {
		const id = `run-${(++this.sequence).toString(36)}`;
		const controller = new AbortController();
		let resolve!: (result: ChildRunResult) => void;
		const promise = new Promise<ChildRunResult>((done) => {
			resolve = done;
		});
		const label = request.label;
		const handle = {
			id,
			request,
			index,
			options,
			controller,
			resolve,
			started: false,
			startedAt: Date.now(),
			progress: {
				index,
				agent: request.agent,
				...(label ? { label } : {}),
				...effortTrace(request),
				status: "queued",
			} satisfies RunProgress,
			promise,
			cancel: () => {},
		} as InternalRunHandle;
		handle.cancel = (reason?: string | Error) => this.cancelHandle(handle, reason);
		this.runs.set(id, handle);
		this.queue.push(handle);
		this.pump();
		this.prune();
		return handle;
	}

	startMany(requests: readonly SubagentRequest[], options: RunOptions): RunHandle[] {
		return requests.map((request, index) => this.start(request, options, index));
	}

	async run(index: number, request: SubagentRequest, options: RunOptions): Promise<ChildRunResult> {
		return this.start(request, options, index).promise;
	}

	async runMany(requests: readonly SubagentRequest[], options: RunOptions & { concurrency?: number }): Promise<ChildRunResult[]> {
		if (requests.length === 0) return [];
		const results = new Array<ChildRunResult>(requests.length);
		const progress = new Map<number, RunProgress>();
		const concurrency = Math.max(1, Math.min(options.concurrency ?? requests.length, requests.length));
		let next = 0;

		const worker = async (): Promise<void> => {
			while (next < requests.length) {
				const index = next++;
				const request = requests[index]!;
				results[index] = await this.run(index, request, {
					...options,
					onProgress: (state) => {
						progress.set(index, state);
						options.onProgress?.(state);
						options.onUpdate?.([...progress.values()].sort((a, b) => a.index - b.index));
					},
				});
			}
		};

		await Promise.all(Array.from({ length: concurrency }, () => worker()));
		return results;
	}

	/** Wait until all (default) or any of the selected runs settle. */
	async wait(ids: string[] | undefined, options: WaitOptions = {}): Promise<WaitOutcome> {
		const selected = ids?.length
			? ids.map((id) => this.requireHandle(id))
			: [...this.runs.values()].filter((handle) => !handle.result);
		if (selected.length === 0) return { completed: [], pending: [], timedOut: false };
		const mode = options.mode ?? "all";
		const settled = () => mode === "any" ? selected.some((handle) => handle.result) : selected.every((handle) => handle.result);
		if (settled()) return this.waitOutcome(selected, false);
		const pending = selected.filter((handle) => !handle.result);
		const work = mode === "any"
			? Promise.race(pending.map((handle) => handle.promise))
			: Promise.all(pending.map((handle) => handle.promise));
		const outcome = await raceWithTimeout(work, options.timeoutMs ?? this.timeoutMs, options.signal);
		if (outcome === "cancelled") return { ...this.waitOutcome(selected, false), cancelled: true };
		return this.waitOutcome(selected, outcome === "timeout");
	}

	/** Read current in-memory state; omitted ids returns every retained run. */
	status(ids?: string[]): RunStatus[] {
		const handles = ids?.length ? ids.map((id) => this.requireHandle(id)) : [...this.runs.values()];
		return handles.map((handle) => this.runStatus(handle));
	}

	/** Send a steering message to a running child. */
	async steer(id: string, message: string): Promise<void> {
		if (!message.trim()) throw new Error("subagent_steer: message must not be empty.");
		const handle = this.requireHandle(id);
		if (handle.result) throw new Error(`Run ${id} has already finished.`);
		if (handle.progress.status === "queued") throw new Error(`Run ${id} is queued and not ready for steering yet.`);
		if (!handle.session?.steer) throw new Error(`Run ${id} is not ready for steering yet.`);
		await handle.session.steer(message);
	}

	/** Stop selected runs, or every active run when ids is omitted. */
	stop(ids?: string[], reason?: string): RunStatus[] {
		const handles = ids?.length
			? ids.map((id) => this.requireHandle(id))
			: [...this.runs.values()].filter((handle) => !handle.result);
		for (const handle of handles) handle.cancel(reason ?? "Subagent run was stopped.");
		return handles.map((handle) => this.runStatus(handle));
	}

	async dispose(): Promise<void> {
		for (const handle of this.runs.values()) {
			if (!handle.result) handle.cancel("Subagent engine disposed.");
		}
		this.queue.length = 0;
		await this.host.disposeAll?.();
	}

	private pump(): void {
		while (this.active < this.maxConcurrentRuns && this.queue.length > 0) {
			const handle = this.queue.shift()!;
			if (handle.result) continue;
			this.launch(handle);
		}
	}

	private launch(handle: InternalRunHandle): void {
		handle.started = true;
		handle.startedAt = Date.now();
		this.active += 1;
		handle.progress = { ...handle.progress, status: "running" };
		void this.execute(handle).then(
			(result) => {
				handle.result = result;
				handle.resolve(result);
			},
			(error: unknown) => {
				const result = this.unexpectedResult(handle, error);
				handle.result = result;
				handle.resolve(result);
			},
		).finally(() => {
			this.active -= 1;
			this.pump();
		});
	}

	private cancelHandle(handle: InternalRunHandle, reason?: string | Error): void {
		if (handle.result) return;
		const error = reason instanceof Error ? reason : new Error(reason ?? "Subagent run was stopped.");
		if (!handle.started) {
			const index = this.queue.indexOf(handle);
			if (index >= 0) this.queue.splice(index, 1);
			const result = this.stoppedResult(handle, error.message);
			handle.result = result;
			handle.progress = {
				index: handle.index,
				agent: handle.request.agent,
				...(handle.request.label ? { label: handle.request.label } : {}),
				...effortTrace(handle.request),
				status: "failed",
				error: error.message,
				durationMs: 0,
			};
			handle.resolve(result);
			return;
		}
		handle.controller.abort(error);
	}

	private stoppedResult(handle: InternalRunHandle, message: string): ChildRunResult {
		return {
			runId: handle.id,
			index: handle.index,
			agent: handle.request.agent,
			task: handle.request.task,
			...(handle.request.label ? { label: handle.request.label } : {}),
			...effortTrace(handle.request),
			exitCode: 1,
			output: "",
			error: message,
			errorKind: "aborted",
			usage: emptyUsage(),
			turns: 0,
			toolCalls: 0,
			durationMs: 0,
			aborted: true,
		};
	}

	private unexpectedResult(handle: InternalRunHandle, error: unknown): ChildRunResult {
		const message = error instanceof Error ? error.message : String(error);
		return {
			runId: handle.id,
			index: handle.index,
			agent: handle.request.agent,
			task: handle.request.task,
			...(handle.request.label ? { label: handle.request.label } : {}),
			...effortTrace(handle.request),
			exitCode: 1,
			output: "",
			error: message,
			errorKind: "unknown",
			usage: emptyUsage(),
			turns: 0,
			toolCalls: 0,
			durationMs: 0,
		};
	}

	private requireHandle(id: string): InternalRunHandle {
		const handle = this.runs.get(id);
		if (!handle) throw new Error(`Unknown run id '${id}'.`);
		return handle;
	}

	private waitOutcome(handles: InternalRunHandle[], timedOut: boolean): WaitOutcome {
		return {
			completed: handles.flatMap((handle) => handle.result ? [handle.result] : []),
			pending: handles.flatMap((handle) => handle.result ? [] : [handle.id]),
			timedOut,
		};
	}

	private runStatus(handle: InternalRunHandle): RunStatus {
		const result = handle.result;
		const label = handle.request.label;
		const error = result?.error ?? handle.progress.error;
		const durationMs = result?.durationMs ?? handle.progress.durationMs;
		const status = result
			? (result.exitCode === 0 ? "completed" : "failed")
			: handle.progress.status === "queued" ? "queued" : "running";
		return {
			runId: handle.id,
			agent: handle.request.agent,
			...(label ? { label } : {}),
			...effortTrace(handle.request),
			task: handle.request.task,
			startedAt: handle.startedAt,
			status,
			...(handle.progress.currentTool && !result ? { currentTool: handle.progress.currentTool } : {}),
			...(handle.progress.output ? { output: handle.progress.output } : {}),
			...(error ? { error } : {}),
			...(result?.errorKind ? { errorKind: result.errorKind } : {}),
			...(result ? { turns: result.turns, toolCalls: result.toolCalls, cost: result.usage.cost } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}

	private prune(): void {
		if (this.runs.size <= MAX_RETAINED_RUNS) return;
		for (const [id, handle] of this.runs) {
			if (this.runs.size <= MAX_RETAINED_RUNS) break;
			if (handle.result) this.runs.delete(id);
		}
	}

	private async execute(handle: InternalRunHandle): Promise<ChildRunResult> {
		const request = handle.request;
		const options = handle.options;
		const controller = handle.controller;
		const index = handle.index;
		const startedAt = Date.now();
		const label = request.label;
		const progress = (patch: Partial<RunProgress>): void => {
			handle.progress = { ...handle.progress, ...patch };
			options.onProgress?.(handle.progress);
		};

		let session: ChildSession | undefined;
		let unsubscribe: (() => void) | undefined;
		const usage = emptyUsage();
		let turns = 0;
		let toolCalls = 0;
		let output = "";
		let outputTruncated = false;
		let failure: string | undefined;
		let errorKind: RunErrorKind | undefined;
		let budgetError: string | undefined;
		let aborted = false;
		let timedOut = false;
		let stalled = false;
		let stage: "plan" | "open" | "prompt" = "plan";
		const userSignal = options.signal;
		const forwardAbort = () => controller.abort(userSignal?.reason ?? new Error("Subagent run was aborted."));
		if (userSignal?.aborted) forwardAbort();
		else userSignal?.addEventListener("abort", forwardAbort, { once: true });
		const timeoutMs = request.timeoutMs ?? this.timeoutMs;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error(`Subagent timed out after ${timeoutMs}ms.`));
		}, timeoutMs);
		let launchTimer: ReturnType<typeof setTimeout> | undefined;
		let stallTimer: ReturnType<typeof setTimeout> | undefined;
		const touchStall = (): void => {
			if (stallTimer) clearTimeout(stallTimer);
			stallTimer = setTimeout(() => {
				stalled = true;
				controller.abort(new Error(`Subagent stalled for ${this.stallTimeoutMs}ms without activity.`));
			}, this.stallTimeoutMs);
		};
		const stopWithBudget = (message: string): void => {
			if (budgetError) return;
			budgetError = message;
			controller.abort(new Error(message));
		};
		const onStop = (): void => {
			void session?.abort().catch(() => {});
		};
		controller.signal.addEventListener("abort", onStop, { once: true });
		let onAbortRace: (() => void) | undefined;
		const stopped = new Promise<never>((_, reject) => {
			onAbortRace = () => reject(abortError(controller.signal));
			if (controller.signal.aborted) onAbortRace();
			else controller.signal.addEventListener("abort", onAbortRace, { once: true });
		});
		stopped.catch(() => {});

		try {
			if (controller.signal.aborted) throw abortError(controller.signal);
			const profile = request.definition ?? this.registry.resolve(request.agent, options.cwd);
			const plan = planRun(profile, request, {
				cwd: options.cwd,
				signal: controller.signal,
				parentModel: options.parentModel,
				parentThinking: options.parentThinking,
				allowedRoots: this.allowedRoots,
				allowedModels: this.allowedModels,
				maxTaskChars: this.maxTaskChars,
				readOnly: this.readOnly,
			});
			progress({});
			stage = "open";
			launchTimer = setTimeout(() => {
				timedOut = true;
				controller.abort(new Error(`Subagent launch timed out after ${this.launchTimeoutMs}ms.`));
			}, this.launchTimeoutMs);
			const opening = this.host.open(plan);
			void opening.then(
				(late) => {
					if (controller.signal.aborted) void Promise.resolve(late.dispose()).catch(() => {});
				},
				() => {},
			);
			session = await Promise.race([opening, stopped]);
			clearTimeout(launchTimer);
			launchTimer = undefined;
			handle.session = session;
			if (controller.signal.aborted) throw abortError(controller.signal);
			stage = "prompt";
			touchStall();
			unsubscribe = session.subscribe((event: ChildSessionEvent) => {
				touchStall();
				if (event.type === "tool_execution_start") {
					toolCalls += 1;
					if (toolCalls > this.maxToolCalls) {
						stopWithBudget(`Subagent exceeded maxToolCalls (${this.maxToolCalls}).`);
						return;
					}
					progress({ currentTool: event.toolName });
					return;
				}
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				turns += 1;
				if (turns > this.maxTurns) {
					stopWithBudget(`Subagent exceeded maxTurns (${this.maxTurns}).`);
					return;
				}
				addUsage(usage, event.message.usage);
				if (this.maxCost !== undefined && usage.cost > this.maxCost) {
					stopWithBudget(`Subagent exceeded maxCost ($${this.maxCost}).`);
					return;
				}
				const text = messageText(event.message);
				if (text.trim()) {
					const capped = capText(text, this.maxOutputChars);
					output = capped.text;
					if (capped.truncated) outputTruncated = true;
					progress({ output });
				}
			});
			const prompt = session.prompt(request.task);
			prompt.catch(() => {});
			await Promise.race([prompt, stopped]);
		} catch (error) {
			if (!failure) {
				failure = error instanceof Error ? error.message : String(error);
				errorKind = error instanceof PolicyError ? "policy" : stage === "plan" ? "validation" : "child";
			}
		} finally {
			clearTimeout(timer);
			if (launchTimer) clearTimeout(launchTimer);
			if (stallTimer) clearTimeout(stallTimer);
			userSignal?.removeEventListener("abort", forwardAbort);
			if (onAbortRace) controller.signal.removeEventListener("abort", onAbortRace);
			controller.signal.removeEventListener("abort", onStop);
			if (budgetError) {
				failure = budgetError;
				errorKind = "budget";
			} else if (stalled) {
				failure = abortError(controller.signal).message;
				errorKind = "timeout";
			} else if (timedOut) {
				failure = abortError(controller.signal).message;
				errorKind = "timeout";
			} else if (controller.signal.aborted) {
				failure = abortError(controller.signal).message;
				aborted = true;
				errorKind = "aborted";
			}
			unsubscribe?.();
			if (session) {
				const messages = session.messages;
				const finalText = finalAssistantText(messages);
				if (finalText || messages.length) output = finalText;
				const capped = capText(output, this.maxOutputChars);
				output = capped.text;
				if (capped.truncated) outputTruncated = true;
				if (!failure) {
					const terminal = terminalError(messages);
					if (terminal) {
						failure = terminal;
						errorKind = "child";
					}
				}
				try {
					await session.dispose();
				} catch (error) {
					if (!failure) {
						failure = error instanceof Error ? error.message : String(error);
						errorKind = "child";
					}
				}
				handle.session = undefined;
			}
		}

		if (!failure && !output.trim()) {
			failure = "Subagent returned no output.";
			errorKind = "child";
		}
		if (failure && !errorKind) errorKind = "unknown";
		const exitCode = failure ? 1 : 0;
		const durationMs = Date.now() - startedAt;
		const finalProgress: RunProgress = {
			index,
			agent: request.agent,
			...(label ? { label } : {}),
			...effortTrace(request),
			status: exitCode === 0 ? "completed" : "failed",
			...(output ? { output } : {}),
			...(failure ? { error: failure } : {}),
			durationMs,
		};
		handle.progress = finalProgress;
		options.onProgress?.(finalProgress);
		return {
			runId: handle.id,
			index,
			agent: request.agent,
			task: request.task,
			...(label ? { label } : {}),
			...effortTrace(request),
			...(session?.sessionId ? { sessionId: session.sessionId } : {}),
			exitCode,
			output,
			...(failure ? { error: failure } : {}),
			...(errorKind ? { errorKind } : {}),
			...(outputTruncated ? { outputTruncated: true } : {}),
			usage,
			turns,
			toolCalls,
			durationMs,
			...(aborted ? { aborted: true } : {}),
			...(timedOut ? { timedOut: true } : {}),
		};
	}
}
