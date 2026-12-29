import type { ChildRunResult, RunProgress, RunStatus } from "./types.ts";

export type StopTarget = Pick<RunStatus, "runId" | "status" | "phase">;

export function canStop({ status, phase }: StopTarget): boolean {
	return (status === "running" || status === "queued") && phase !== "stopping" && phase !== "settling" && phase !== "settled";
}

/** Pure selection, also usable on a copy of a recorded stop receipt's `before`. */
export function decideStop(before: readonly StopTarget[]) {
	const requested: string[] = [], unchanged: string[] = [];
	for (const target of before) (canStop(target) ? requested : unchanged).push(target.runId);
	return { requested, unchanged };
}

/** Explicit projection for persistent Pi details. Never spread a request, message, error or session. */
export function runMetadata(run: RunStatus | RunProgress | ChildRunResult) {
	const final = "exitCode" in run;
	return {
		runId: run.runId, index: "index" in run ? run.index : undefined,
		status: final ? (run.exitCode ? "failed" : "completed") : run.status,
		phase: final ? "settled" : run.phase,
		effort: run.effort, model: run.model?.slice(0, 256), thinking: run.thinking,
		currentTool: !final ? run.currentTool?.slice(0, 80) : undefined,
		turns: run.turns, toolCalls: run.toolCalls, usage: run.usage,
		durationMs: run.durationMs, queueMs: "queueMs" in run ? run.queueMs : undefined,
		errorKind: "errorKind" in run ? run.errorKind : undefined,
		exitCode: final ? run.exitCode : undefined,
		outputTruncated: "outputTruncated" in run ? run.outputTruncated : undefined,
	};
}

export const operations = ["subagent", "subagent_models", "subagent_agents", "subagent_wait", "subagent_status", "subagent_steer", "subagent_stop"] as const;
export type Operation = typeof operations[number];

interface Evidence {
	id: string;
	tool: string;
	outcome: "success" | "error" | "unknown";
	runIds?: string[];
}

/** Read only the supplied Pi branch. No callbacks, engine, credentials or fallback to current state. */
export function inspectBranch(branch: readonly unknown[]): Evidence[] {
	const calls = new Map<string, Evidence>();
	const evidence: Evidence[] = [];
	const supported = (name: unknown): name is Operation => operations.includes(name as Operation);
	for (const entry of branch) {
		if (!entry || typeof entry !== "object" || !("message" in entry)) continue;
		const message = entry.message as { role?: string; content?: unknown; toolName?: string; toolCallId?: string; details?: { runIds?: unknown }; isError?: boolean } | null;
		if (message?.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block?.type !== "toolCall" || typeof block.id !== "string" || !supported(block.name)) continue;
				const call: Evidence = { id: block.id, tool: block.name, outcome: "unknown" };
				calls.set(block.id, call);
				evidence.push(call);
			}
		} else if (message?.role === "toolResult" && supported(message.toolName) && typeof message.toolCallId === "string") {
			const call = calls.get(message.toolCallId);
			if (!call || call.tool !== message.toolName) {
				evidence.push({ id: message.toolCallId, tool: message.toolName, outcome: "unknown" });
				continue;
			}
			calls.delete(call.id);
			if (typeof message.isError === "boolean") call.outcome = message.isError ? "error" : "success";
			const ids = message.details?.runIds;
			if (Array.isArray(ids)) call.runIds = ids.slice(0, 200).filter(id => typeof id === "string" && /^run-[a-z0-9-]{1,40}$/.test(id));
		}
	}
	return evidence;
}
