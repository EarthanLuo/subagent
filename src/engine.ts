import { AgentRegistry, type AgentRegistryOptions } from "./agents.ts";
import { PiSessionHost } from "./pi-host.ts";
import { planRun } from "./plan.ts";
import type {
	ChildMessage,
	ChildRunResult,
	ChildSession,
	ChildSessionEvent,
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

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_RETAINED_RUNS = 200;

interface InternalRunHandle extends RunHandle {
	session?: ChildSession;
	cancel(reason?: string): void;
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
	private readonly runs = new Map<string, InternalRunHandle>();
	private sequence = 0;

	constructor(options: SubagentEngineOptions = {}) {
		this.registry = options.registry ?? new AgentRegistry(options.registryOptions);
		this.host = options.host ?? new PiSessionHost();
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	/** Start a child and return immediately; await handle.promise or use wait(). */
	start(request: SubagentRequest, options: RunOptions, index = 0): RunHandle {
		const id = `run-${(++this.sequence).toString(36)}`;
		const controller = new AbortController();
		const label = request.label;
		const handle = {
			id,
			request,
			progress: {
				index,
				agent: request.agent,
				...(label ? { label } : {}),
				status: "running",
			} satisfies RunProgress,
			promise: Promise.resolve({} as ChildRunResult),
			cancel: (reason?: string) => {
				if (handle.result) return;
				controller.abort(reason instanceof Error ? reason : new Error(reason ?? "Subagent run was stopped."));
			},
		} as InternalRunHandle;
		handle.promise = this.execute(handle, index, request, options, controller);
		this.runs.set(id, handle);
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
		await this.host.disposeAll?.();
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
		return {
			runId: handle.id,
			agent: handle.request.agent,
			...(label ? { label } : {}),
			status: result ? (result.exitCode === 0 ? "completed" : "failed") : "running",
			...(handle.progress.currentTool && !result ? { currentTool: handle.progress.currentTool } : {}),
			...(handle.progress.output ? { output: handle.progress.output } : {}),
			...(error ? { error } : {}),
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

	private async execute(
		handle: InternalRunHandle,
		index: number,
		request: SubagentRequest,
		options: RunOptions,
		controller: AbortController,
	): Promise<ChildRunResult> {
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
		let failure: string | undefined;
		let aborted = false;
		let timedOut = false;
		const userSignal = options.signal;
		const forwardAbort = () => controller.abort(userSignal?.reason ?? new Error("Subagent run was aborted."));
		if (userSignal?.aborted) forwardAbort();
		else userSignal?.addEventListener("abort", forwardAbort, { once: true });
		const timeoutMs = request.timeoutMs ?? this.timeoutMs;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error(`Subagent timed out after ${timeoutMs}ms.`));
		}, timeoutMs);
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
			const profile = this.registry.resolve(request.agent, options.cwd);
			const plan = planRun(profile, request, {
				cwd: options.cwd,
				signal: controller.signal,
				parentModel: options.parentModel,
				parentThinking: options.parentThinking,
			});
			progress({});
			session = await this.host.open(plan);
			handle.session = session;
			if (controller.signal.aborted) throw abortError(controller.signal);
			unsubscribe = session.subscribe((event: ChildSessionEvent) => {
				if (event.type === "tool_execution_start") {
					toolCalls += 1;
					progress({ currentTool: event.toolName });
					return;
				}
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				turns += 1;
				addUsage(usage, event.message.usage);
				const text = messageText(event.message);
				if (text.trim()) {
					output = text;
					progress({ output: text });
				}
			});
			const prompt = session.prompt(request.task);
			prompt.catch(() => {});
			await Promise.race([prompt, stopped]);
		} catch (error) {
			failure ??= error instanceof Error ? error.message : String(error);
		} finally {
			clearTimeout(timer);
			userSignal?.removeEventListener("abort", forwardAbort);
			if (onAbortRace) controller.signal.removeEventListener("abort", onAbortRace);
			controller.signal.removeEventListener("abort", onStop);
			if (controller.signal.aborted) {
				failure = abortError(controller.signal).message;
				aborted = !timedOut;
			}
			unsubscribe?.();
			if (session) {
				const messages = session.messages;
				const finalText = finalAssistantText(messages);
				if (finalText || messages.length) output = finalText;
				failure ??= terminalError(messages);
				try {
					await session.dispose();
				} catch (error) {
					failure ??= error instanceof Error ? error.message : String(error);
				}
				handle.session = undefined;
			}
		}

		if (!failure && !output.trim()) failure = "Subagent returned no output.";
		const exitCode = failure ? 1 : 0;
		const durationMs = Date.now() - startedAt;
		const finalProgress: RunProgress = {
			index,
			agent: request.agent,
			...(label ? { label } : {}),
			status: exitCode === 0 ? "completed" : "failed",
			...(output ? { output } : {}),
			...(failure ? { error: failure } : {}),
			durationMs,
		};
		handle.progress = finalProgress;
		options.onProgress?.(finalProgress);
		const result: ChildRunResult = {
			runId: handle.id,
			index,
			agent: request.agent,
			task: request.task,
			...(label ? { label } : {}),
			...(session?.sessionId ? { sessionId: session.sessionId } : {}),
			exitCode,
			output,
			...(failure ? { error: failure } : {}),
			usage,
			turns,
			toolCalls,
			durationMs,
			...(aborted ? { aborted: true } : {}),
			...(timedOut ? { timedOut: true } : {}),
		};
		handle.result = result;
		return result;
	}
}
