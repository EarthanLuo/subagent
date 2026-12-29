import { randomUUID } from "node:crypto";
import { decideStop } from "./receipts.ts";
import { effortTrace, MAX_TIMER_MS } from "./plan.ts";
import type { ChildRunResult, ChildSession, RunHandle, RunOptions, RunProgress, RunStatus, SubagentRequest, WaitOutcome } from "./types.ts";

export const RETENTION = 200;

export interface WaitOptions {
	mode?: "all" | "any";
	timeoutMs?: number;
	signal?: AbortSignal;
}

interface Batch {
	options: RunOptions;
	slots: number;
	remaining: Set<Job>;
	onAbort: () => void;
}

export interface Job extends RunHandle {
	rejection?: string;
	progress: RunProgress & { phase: NonNullable<RunProgress["phase"]> };
	batch?: Batch;
	controller: AbortController;
	queuedAt: number;
	startedAt?: number;
	endedAt?: number;
	session?: ChildSession;
	steering?: AbortController;
	resolve: (result: ChildRunResult) => void;
}

export function failure(job: Job, error: string, errorKind: ChildRunResult["errorKind"]): ChildRunResult {
	return {
		runId: job.id, index: job.progress.index, agent: job.request.agent, label: job.request.label,
		...effortTrace(job.progress), task: job.request.task, exitCode: 1, output: "", error, errorKind,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, turns: 0, toolCalls: 0,
		durationMs: job.startedAt === undefined ? 0 : Date.now() - job.startedAt,
		...(errorKind === "aborted" ? { aborted: true } : {}),
	};
}

function snapshot(job: Job, now: number): RunStatus {
	const { index: _, ...progress } = job.progress;
	const { startedAt, endedAt, queuedAt, result } = job;
	return {
		...progress, runId: job.id, task: job.request.task, queuedAt, startedAt: startedAt ?? queuedAt,
		queueMs: Math.max(0, (startedAt ?? endedAt ?? now) - queuedAt),
		...(endedAt !== undefined ? { endedAt } : {}),
		...(progress.usage ? { cost: progress.usage.cost, usage: { ...progress.usage } } : {}),
		...(result?.errorKind ? { errorKind: result.errorKind } : {}),
		...(result?.outputTruncated ? { outputTruncated: true } : {}),
	};
}

function notify(listener: () => void): void {
	try { listener(); } catch { /* Observers cannot own a slot or change an outcome. */ }
}

/** One registry per engine. Batches share abort wiring, not a second worker pool. */
export class RunRegistry {
	private readonly prefix = `run-${randomUUID().slice(0, 8)}-`;
	private sequence = 0;
	private readonly runs = new Map<string, Job>();
	private readonly queue: Job[] = [];
	private readonly finished = new Set<Job>();
	private readonly changes = new Set<() => void>();
	private readonly waiters = new Set<() => void>();
	private readonly limit: number;
	private readonly execute: (job: Job, options: RunOptions) => Promise<ChildRunResult>;
	private active = 0;
	private pumping = false;
	private paused = false;

	constructor(limit: number, execute: RunRegistry["execute"]) {
		this.limit = limit;
		this.execute = execute;
	}

	get outstanding(): number { return this.active + this.queue.length; }

	subscribe(listener: () => void): () => void {
		this.changes.add(listener);
		return () => this.changes.delete(listener);
	}

	private changed(): void {
		for (const listener of this.changes) notify(listener);
	}

	update(job: Job, patch: Partial<Job["progress"]>): void {
		if (job.result) return;
		job.progress = { ...job.progress, ...patch };
		this.publish(job);
	}

	private publish(job: Job): void {
		const callback = job.batch?.options.onProgress;
		if (callback) notify(() => callback({ ...job.progress, ...(job.progress.usage ? { usage: { ...job.progress.usage } } : {}) }));
		this.changed();
	}

	enqueue(requests: readonly { request: SubagentRequest; rejection?: string }[], options: RunOptions, offset = 0, concurrency = this.limit): Job[] {
		if (this.paused) throw new Error("Subagent registry is closed.");
		if (!requests.length) return [];
		if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer.");
		const signal = options.signal;
		const batch: Batch = {
			options, slots: concurrency, remaining: new Set(),
			onAbort: () => {
				for (const job of batch.remaining) this.cancel(job, signal?.reason instanceof Error ? signal.reason : new Error("Subagent run was aborted."));
			},
		};
		const jobs = requests.map(({ request, rejection }, i) => {
			const id = this.prefix + (++this.sequence).toString(36);
			let resolve!: Job["resolve"];
			const promise = new Promise<ChildRunResult>((done) => { resolve = done; });
			const job: Job = {
				id, request, rejection, batch, promise, resolve, queuedAt: Date.now(), controller: new AbortController(),
				progress: { runId: id, index: offset + i, agent: request.agent, label: request.label, ...effortTrace(request), status: "queued", phase: "queued" },
			};
			batch.remaining.add(job);
			this.runs.set(id, job);
			this.queue.push(job);
			return job;
		});
		this.prune();
		if (signal?.aborted) batch.onAbort();
		else {
			signal?.addEventListener("abort", batch.onAbort, { once: true });
			this.pump();
			for (const job of jobs) if (job.progress.phase === "queued") this.publish(job);
		}
		return jobs;
	}

	private pump(): void {
		if (this.pumping || this.paused) return;
		this.pumping = true;
		try {
			while (!this.paused && this.active < this.limit && this.queue.length) {
				const index = this.queue.findIndex((job) => job.batch!.slots > 0);
				if (index === -1) break;
				const job = this.queue.splice(index, 1)[0]!;
				this.active++;
				job.batch!.slots--;
				job.startedAt = Date.now();
				this.update(job, { status: "running", phase: "opening" });
				void this.execute(job, job.batch!.options).then(
					(result) => this.settle(job, result),
					() => this.settle(job, failure(job, "Unexpected child execution failure.", "unknown")),
				);
			}
		} finally { this.pumping = false; }
	}

	private settle(job: Job, result: ChildRunResult): void {
		if (job.result) return;
		const batch = job.batch!;
		if (job.startedAt !== undefined) {
			this.active--;
			batch.slots++;
		}
		job.steering?.abort();
		job.steering = undefined;
		job.endedAt = Date.now();
		job.result = result;
		job.progress = {
			runId: job.id, index: result.index, agent: result.agent, label: result.label, ...effortTrace(result),
			status: result.exitCode === 0 ? "completed" : "failed", phase: "settled",
			turns: result.turns, toolCalls: result.toolCalls, usage: result.usage, durationMs: result.durationMs,
			...(result.output ? { output: result.output } : {}), ...(result.error ? { error: result.error } : {}),
		};
		batch.remaining.delete(job);
		if (!batch.remaining.size) batch.options.signal?.removeEventListener("abort", batch.onAbort);
		this.finished.add(job);
		this.prune();
		job.resolve(result);
		this.publish(job);
		job.batch = undefined;
		job.request = { ...job.request, definition: undefined };
		for (const check of this.waiters) check();
		if (job.startedAt !== undefined) this.pump();
	}

	private prune(): void {
		for (const job of this.finished) {
			if (this.runs.size <= RETENTION) break;
			this.finished.delete(job);
			this.runs.delete(job.id);
		}
	}

	private cancel(job: Job, reason: Error): void {
		if (job.result || job.controller.signal.aborted) return;
		if (job.progress.phase === "queued") {
			this.queue.splice(this.queue.indexOf(job), 1);
			this.settle(job, failure(job, reason.message || "Subagent stopped.", "aborted"));
		} else {
			job.controller.abort(reason);
			this.update(job, { phase: "stopping" });
		}
	}

	require(id: string): Job {
		const job = this.runs.get(id);
		if (!job) throw new Error(`Unknown run id '${id}'.`);
		return job;
	}

	private select(ids?: string[], activeOnly = false): Job[] {
		if (ids !== undefined) {
			if (!ids.length) throw new Error("Pass at least one run id or omit ids.");
			return [...new Set(ids)].map((id) => this.require(id));
		}
		return [...this.runs.values()].filter((job) => !activeOnly || !job.result);
	}

	status(ids?: string[]): RunStatus[] {
		const now = Date.now();
		return this.select(ids).map((job) => snapshot(job, now));
	}

	stop(ids?: string[], reason = "Subagent run was stopped.") {
		const selected = this.select(ids, true);
		const before = selected.map(({ id: runId, progress: { status, phase } }) => ({ runId, status, phase }));
		const decision = decideStop(before);
		for (const id of decision.requested) this.cancel(this.require(id), new Error(reason));
		return { before, ...decision, runs: selected.map((job) => snapshot(job, Date.now())) };
	}

	/** A timed-out wait must detach immediately, not retain Promise.race handlers until the run ends. */
	async wait(ids: string[] | undefined, { mode = "all", signal, timeoutMs }: WaitOptions & { timeoutMs: number }): Promise<WaitOutcome> {
		if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) throw new Error("Invalid wait timeout.");
		if (mode !== "all" && mode !== "any") throw new Error("Unknown wait mode.");
		const selected = this.select(ids, true);
		const ready = () => !selected.length || (mode === "any" ? selected.some(job => job.result) : selected.every(job => job.result));
		const outcome = (timedOut: boolean, cancelled = false): WaitOutcome => ({
			completed: selected.flatMap(job => job.result ? [job.result] : []),
			pending: selected.filter(job => !job.result).map(job => job.id), timedOut, ...(cancelled ? { cancelled } : {}),
		});
		if (signal?.aborted || ready()) return outcome(false, signal?.aborted);
		return new Promise((resolve) => {
			const finish = (timedOut: boolean, cancelled = false) => {
				this.waiters.delete(check);
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
				resolve(outcome(timedOut, cancelled));
			};
			const check = () => { if (ready()) finish(false); };
			const cancel = () => finish(false, true);
			const timer = setTimeout(() => finish(true), timeoutMs);
			signal?.addEventListener("abort", cancel, { once: true });
			this.waiters.add(check);
		});
	}

	async drain(permanent: boolean): Promise<void> {
		this.paused = true;
		const pending = this.select(undefined, true);
		if (permanent) this.changes.clear();
		for (const job of pending) this.cancel(job, new Error("Subagent scope ended."));
		await Promise.all(pending.map(job => job.promise));
		this.runs.clear();
		this.finished.clear();
		this.paused = permanent;
		this.changed();
	}
}
