import { effortTrace, PolicyError } from "./plan.ts";
import { failure, type Job, type RunRegistry } from "./runs.ts";
import type { ChildMessage, ChildRunResult, ChildSession, LaunchPlan, RunErrorKind, RunUsage, SessionHost, SessionUsage } from "./types.ts";

export interface Limits {
	timeoutMs: number;
	launchTimeoutMs: number;
	stallTimeoutMs: number;
	maxOutputChars: number;
	maxTurns: number;
	maxToolCalls: number;
	maxCost?: number;
}

function messageText(message: ChildMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content?.filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text).join("") ?? "";
}

function addUsage(total: RunUsage, usage: SessionUsage | undefined): void {
	if (!usage) return;
	const cost = typeof usage.cost === "object" ? usage.cost?.total : usage.cost;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "cost"] as const) {
		const value = key === "cost" ? cost : usage[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) total[key] += value;
	}
}

function terminalError(message: ChildMessage | undefined): string | undefined {
	if (!message) return "Subagent returned no output.";
	if (message.stopReason === "length") return "Subagent response was truncated (stop reason 'length').";
	if (message.stopReason === "aborted") return "Subagent ended with stop reason 'aborted'.";
	if (message.errorMessage || message.stopReason === "error") return "Subagent provider returned an error; check model access and provider settings.";
	if (message.stopReason && message.stopReason !== "stop") return "Subagent ended without a final response.";
	return undefined;
}

/** Bound waiting even when an embedded host throws synchronously or never resolves. */
export async function release(dispose: () => void | Promise<void>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const pending = dispose();
		if (!pending) return true;
		return await Promise.race([
			pending.then(() => true),
			new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 1000); }),
		]);
	} catch { return false; }
	finally { if (timer) clearTimeout(timer); }
}

function abort(session: ChildSession): void {
	try { void session.abort().catch(() => {}); } catch { /* Disposal still runs. */ }
}

/** Owns exactly one attempt. Only the registry can commit or release its slot. */
export async function executeChild(job: Job, runs: RunRegistry, host: SessionHost, plan: LaunchPlan, limits: Limits): Promise<ChildRunResult> {
	const { controller, request } = job;
	const { signal } = controller;
	const timeoutMs = request.timeoutMs ?? limits.timeoutMs;
	const usage: RunUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const tools = new Map<string, string>();
	let turns = 0, toolCalls = 0;
	let session: ChildSession | undefined;
	let unsubscribe: (() => void) | undefined;
	let sessionId: string | undefined;
	let last: ChildMessage | undefined;
	let output = "", preview = "";
	let error: string | undefined;
	let errorKind: RunErrorKind | undefined;
	let accepting = true;
	let cleanupFailed = false;
	let stall: ReturnType<typeof setTimeout> | undefined;
	const interrupt = (kind: "budget" | "timeout", message: string) => {
		if (signal.aborted) return;
		errorKind = kind;
		controller.abort(new Error(message));
		runs.update(job, { phase: "stopping" });
	};
	const touch = () => {
		if (stall) stall.refresh();
		else stall = setTimeout(() => interrupt("timeout", `Subagent stalled for ${limits.stallTimeoutMs}ms without activity.`), limits.stallTimeoutMs);
	};
	const timer = setTimeout(() => interrupt("timeout", `Subagent timed out after ${timeoutMs}ms.`), timeoutMs);
	const launch = setTimeout(() => interrupt("timeout", `Subagent launch timed out after ${limits.launchTimeoutMs}ms.`), limits.launchTimeoutMs);
	let stop!: () => void;
	const interrupted = new Promise<void>((resolve) => {
		stop = () => {
			resolve();
			if (session) abort(session);
		};
		signal.addEventListener("abort", stop, { once: true });
	});
	const fail = (message: string) => {
		error ??= message;
		errorKind ??= "child";
	};
	try {
		signal.throwIfAborted();
		const opening = host.open(plan).then((child) => {
			if (!accepting || signal.aborted) {
				void release(() => child.dispose());
				return;
			}
			session = child;
		});
		await Promise.race([opening, interrupted]);
		clearTimeout(launch);
		signal.throwIfAborted();
		if (!session) throw new Error("No child session was opened.");
		job.session = session;
		sessionId = session.sessionId;
		runs.update(job, {
			phase: "prompting", ...(session.model ? { model: session.model } : {}),
			...(session.thinking ? { thinking: session.thinking } : {}), turns, toolCalls, usage: { ...usage },
		});
		signal.throwIfAborted();
		touch();
		unsubscribe = session.subscribe(event => {
			if (!accepting || signal.aborted) return;
			touch();
			if (event.type === "tool_execution_start") {
				if (++toolCalls > limits.maxToolCalls) return interrupt("budget", `Subagent exceeded maxToolCalls (${limits.maxToolCalls}).`);
				tools.set(event.toolCallId ?? event.toolName ?? "", event.toolName ?? "tool");
				runs.update(job, { currentTool: event.toolName, toolCalls });
			} else if (event.type === "tool_execution_end") {
				tools.delete(event.toolCallId ?? event.toolName ?? "");
				runs.update(job, { currentTool: [...tools.values()].at(-1) });
			} else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
				const limit = Math.min(500, limits.maxOutputChars);
				if (preview.length < limit) {
					preview += event.assistantMessageEvent.delta?.slice(0, limit - preview.length) ?? "";
					// Streaming is visible to status/UI, not a new parent tool update per token.
					job.progress.output = preview;
				}
			} else if (event.type === "message_end" && event.message?.role === "assistant") {
				last = event.message;
				turns++;
				addUsage(usage, last.usage);
				if (limits.maxCost !== undefined && usage.cost > limits.maxCost) return interrupt("budget", `Subagent exceeded maxCost ($${limits.maxCost}).`);
				if (turns > limits.maxTurns) return interrupt("budget", `Subagent exceeded maxTurns (${limits.maxTurns}).`);
				preview = "";
				runs.update(job, { turns, usage: { ...usage }, output: messageText(last).slice(0, limits.maxOutputChars) });
			} else if (event.type === "turn_start" && turns >= limits.maxTurns) {
				interrupt("budget", `Subagent exceeded maxTurns (${limits.maxTurns}).`);
			}
		});
		signal.throwIfAborted();
		await Promise.race([session.prompt(request.task), interrupted]);
		if (!signal.aborted) {
			const messages = session.messages;
			const final = messages.length ? messages.findLast(message => message.role === "assistant") : last;
			const terminal = terminalError(final);
			if (terminal) fail(terminal);
			if (final && !final.errorMessage && final.stopReason !== "error") output = messageText(final);
			if (!output.trim()) fail("Subagent returned no output.");
		}
	} catch (cause) {
		if (!signal.aborted) {
			errorKind = cause instanceof PolicyError ? "policy" : "child";
			fail(cause instanceof Error && cause.message ? cause.message : "Subagent session failed.");
		}
	} finally {
		accepting = false;
		job.session = undefined;
		clearTimeout(timer);
		clearTimeout(launch);
		if (stall) clearTimeout(stall);
		signal.removeEventListener("abort", stop);
		try { unsubscribe?.(); } catch { fail("Could not unsubscribe from child events."); }
		if (session) {
			if (!signal.aborted) runs.update(job, { phase: "settling", currentTool: undefined });
			cleanupFailed = !await release(() => session!.dispose());
		}
	}
	if (signal.aborted) {
		error = signal.reason instanceof Error && signal.reason.message ? signal.reason.message : "Subagent was stopped.";
		if (errorKind !== "timeout" && errorKind !== "budget") errorKind = "aborted";
		output = "";
	}
	if (cleanupFailed) {
		error = `${error ? `${error} ` : ""}Child cleanup failed or timed out; disposal is unconfirmed.`;
		errorKind ??= "child";
	}
	const truncated = output.length > limits.maxOutputChars;
	if (truncated) output = `${output.slice(0, limits.maxOutputChars)}\n…[truncated ${output.length - limits.maxOutputChars} chars]`;
	return {
		...(error ? failure(job, error, errorKind) : {
			runId: job.id, index: job.progress.index, agent: request.agent, label: request.label, task: request.task,
			...effortTrace(job.progress), exitCode: 0, durationMs: Date.now() - job.startedAt!,
		}),
		...(sessionId ? { sessionId } : {}), usage, turns, toolCalls, output,
		...(truncated ? { outputTruncated: true } : {}), ...(errorKind === "timeout" ? { timedOut: true } : {}),
	};
}
