import { AgentRegistry, type AgentRegistryOptions } from "./agents.ts";
import { PiSessionHost } from "./pi-host.ts";
import { planRun } from "./plan.ts";
import type {
	ChildMessage,
	ChildRunResult,
	ChildSession,
	ChildSessionEvent,
	RunOptions,
	RunProgress,
	RunUsage,
	SessionHost,
	SessionUsage,
	SubagentRequest,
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

export interface SubagentEngineOptions {
	registry?: AgentRegistry;
	registryOptions?: AgentRegistryOptions;
	host?: SessionHost;
	/** Default wall-clock timeout per child; override per request with timeoutMs. */
	timeoutMs?: number;
}

/**
 * Minimal subagent runtime: one request maps to one Pi child session.
 * Concurrency is composed by runMany; there is no durability layer, daemon,
 * polling loop or second execution path.
 */
export class SubagentEngine {
	readonly registry: AgentRegistry;
	private readonly host: SessionHost;
	private readonly timeoutMs: number;

	constructor(options: SubagentEngineOptions = {}) {
		this.registry = options.registry ?? new AgentRegistry(options.registryOptions);
		this.host = options.host ?? new PiSessionHost();
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	async run(index: number, request: SubagentRequest, options: RunOptions): Promise<ChildRunResult> {
		const startedAt = Date.now();
		const label = request.label;
		const progress = (patch: Partial<RunProgress>): void => {
			options.onProgress?.({
				index,
				agent: request.agent,
				...(label ? { label } : {}),
				status: "running",
				...patch,
			});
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
		const controller = new AbortController();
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
			}
		}

		if (!failure && !output.trim()) failure = "Subagent returned no output.";
		const exitCode = failure ? 1 : 0;
		const durationMs = Date.now() - startedAt;
		options.onProgress?.({
			index,
			agent: request.agent,
			...(label ? { label } : {}),
			status: exitCode === 0 ? "completed" : "failed",
			...(output ? { output } : {}),
			...(failure ? { error: failure } : {}),
			durationMs,
		});
		return {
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

	async dispose(): Promise<void> {
		await this.host.disposeAll?.();
	}
}
