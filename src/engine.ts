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

function abortError(signal: AbortSignal | undefined): Error | undefined {
	if (!signal?.aborted) return undefined;
	return signal.reason instanceof Error ? signal.reason : new Error("Subagent run was aborted.");
}

function finalAssistantText(messages: readonly ChildMessage[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		const text = messageText(message);
		if (text.trim()) return text;
	}
	return "";
}

function terminalError(session: ChildSession, messages: readonly ChildMessage[]): string | undefined {
	const last = [...messages].reverse().find((message) => message.role === "assistant");
	if (last?.errorMessage) return last.errorMessage;
	if (last?.stopReason === "error" || last?.stopReason === "aborted") return `Subagent ended with stop reason '${last.stopReason}'.`;
	void session;
	return undefined;
}

export interface SubagentEngineOptions {
	registry?: AgentRegistry;
	registryOptions?: AgentRegistryOptions;
	host?: SessionHost;
}

/**
 * Minimal subagent runtime: one request maps to one Pi child session.
 * Concurrency is composed by runMany; there is no durability layer, daemon,
 * polling loop or second execution path.
 */
export class SubagentEngine {
	readonly registry: AgentRegistry;
	private readonly host: SessionHost;

	constructor(options: SubagentEngineOptions = {}) {
		this.registry = options.registry ?? new AgentRegistry(options.registryOptions);
		this.host = options.host ?? new PiSessionHost();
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
		const signal = options.signal;
		const onAbort = (): void => {
			aborted = true;
			void session?.abort().catch(() => {});
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const profile = this.registry.resolve(request.agent, options.cwd);
			const plan = planRun(profile, request, {
				cwd: options.cwd,
				signal,
				parentModel: options.parentModel,
				parentThinking: options.parentThinking,
			});
			progress({});
			session = await this.host.open(plan);
			if (aborted || signal?.aborted) await session.abort();
			unsubscribe = session.subscribe((event: ChildSessionEvent) => {
				if (event.type === "tool_execution_start") {
					toolCalls += 1;
					progress({ currentTool: event.toolName });
					return;
				}
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				turns += 1;
				addUsage(usage, event.message.usage);
				if (event.message.errorMessage) failure = event.message.errorMessage;
				const text = messageText(event.message);
				if (text.trim()) {
					output = text;
					progress({ output: text });
				}
			});
			await session.prompt(request.task);
		} catch (error) {
			failure ??= error instanceof Error ? error.message : String(error);
		} finally {
			const abortReason = abortError(signal);
			if (aborted || abortReason) {
				aborted = true;
				failure = abortReason?.message ?? "Subagent run was aborted.";
			}
			unsubscribe?.();
			signal?.removeEventListener("abort", onAbort);
			if (session) {
				const messages = session.messages;
				if (!output) output = finalAssistantText(messages);
				failure ??= terminalError(session, messages);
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
