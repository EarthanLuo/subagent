import { AgentRegistry, profileFromDefinition, type AgentDefinitionInput, type AgentRegistryOptions } from "./agents.ts";
import { executeChild, release, type Limits } from "./execution.ts";
import { listAvailableModels, loadPiAiThinkingLevels, type ModelListPage, type ModelRuntimeLike, type SupportedThinkingLevels } from "./models.ts";
import { PiSessionHost } from "./pi-host.ts";
import { MAX_TIMER_MS, planRun, PolicyError } from "./plan.ts";
import { failure, RunRegistry, type Job, type WaitOptions } from "./runs.ts";
import type { AgentProfile, ChildRunResult, RunHandle, RunOptions, RunProgress, RunStatus, SessionHost, SubagentRequest, WaitOutcome } from "./types.ts";

export type { WaitOptions } from "./runs.ts";

export interface SubagentEngineOptions extends Partial<Limits> {
	registry?: AgentRegistry;
	registryOptions?: AgentRegistryOptions;
	host?: SessionHost;
	maxConcurrentRuns?: number;
	maxTaskChars?: number;
	allowedRoots?: string[];
	allowedModels?: string[];
	readOnly?: boolean;
	modelRuntime?: () => Promise<ModelRuntimeLike>;
	supportedThinkingLevels?: SupportedThinkingLevels;
}

function limit(name: string, value: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
	return value;
}

/** Stop waiting even if an optional SDK operation ignores its signal. Never retry it. */
async function bounded<T>(signals: AbortSignal[], ms: number, message: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const deadline = new AbortController();
	const signal = AbortSignal.any([...signals, deadline.signal]);
	if (signal.aborted) throw new Error(message);
	const timer = setTimeout(() => deadline.abort(), ms);
	let stop!: () => void;
	const cancelled = new Promise<never>((_, reject) => { stop = () => reject(new Error(message)); });
	signal.addEventListener("abort", stop, { once: true });
	try { return await Promise.race([cancelled, work(signal)]); }
	finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
	}
}

/** Public orchestration primitives. Only the caller decides which run to start next. */
export class SubagentEngine {
	readonly registry: AgentRegistry;
	private readonly host: SessionHost;
	private readonly modelHost: PiSessionHost;
	private readonly supported?: SupportedThinkingLevels;
	private readonly runs: RunRegistry;
	private readonly limits: Limits;
	private readonly policy: Pick<SubagentEngineOptions, "allowedRoots" | "allowedModels" | "readOnly"> & { maxTaskChars: number };
	private readonly timeoutCeiling?: number;
	private scope = new AbortController();
	private closing?: Promise<void>;
	private resetting?: Promise<void>;

	constructor(options: SubagentEngineOptions = {}) {
		this.registry = options.registry ?? new AgentRegistry(options.registryOptions);
		const piHost = options.host instanceof PiSessionHost ? options.host : new PiSessionHost({
			runtime: options.modelRuntime, supportedThinkingLevels: options.supportedThinkingLevels,
		});
		this.host = options.host ?? piHost;
		this.modelHost = piHost;
		this.supported = options.supportedThinkingLevels;
		this.timeoutCeiling = options.timeoutMs;
		this.limits = {
			timeoutMs: limit("timeoutMs", options.timeoutMs ?? 1_800_000, 1, MAX_TIMER_MS),
			launchTimeoutMs: limit("launchTimeoutMs", options.launchTimeoutMs ?? 60_000, 1, MAX_TIMER_MS),
			stallTimeoutMs: limit("stallTimeoutMs", options.stallTimeoutMs ?? 300_000, 1, MAX_TIMER_MS),
			maxTurns: limit("maxTurns", options.maxTurns ?? 200),
			maxToolCalls: limit("maxToolCalls", options.maxToolCalls ?? 1000, 0),
			maxOutputChars: limit("maxOutputChars", options.maxOutputChars ?? 50_000),
			maxCost: options.maxCost,
		};
		if (options.maxCost !== undefined && (!Number.isFinite(options.maxCost) || options.maxCost <= 0)) throw new Error("maxCost must be positive.");
		this.policy = {
			maxTaskChars: limit("maxTaskChars", options.maxTaskChars ?? 100_000), readOnly: options.readOnly,
			allowedRoots: options.allowedRoots?.slice(), allowedModels: options.allowedModels?.slice(),
		};
		this.runs = new RunRegistry(limit("maxConcurrentRuns", options.maxConcurrentRuns ?? 8), (job, opts) => this.execute(job, opts));
	}

	get outstanding(): number { return this.runs.outstanding; }

	subscribe(listener: () => void): () => void { return this.runs.subscribe(listener); }

	private checkOpen(): void {
		if (this.scope.signal.aborted) throw new Error("Subagent scope is closed.");
	}

	async listModels(options: { provider?: string; offset?: number; signal?: AbortSignal } = {}): Promise<ModelListPage> {
		this.checkOpen();
		const signals = options.signal ? [this.scope.signal, options.signal] : [this.scope.signal];
		return bounded(signals, this.limits.launchTimeoutMs, "subagent_models: cancelled or timed out.", async signal => {
			let runtime: ModelRuntimeLike;
			let supported: SupportedThinkingLevels;
			try {
				runtime = await this.modelHost.getModelRuntime();
				supported = this.supported ?? await loadPiAiThinkingLevels();
			} catch {
				throw new Error("subagent_models: failed to initialize the child model runtime or thinking levels; check Pi configuration. Credential details are not included.");
			}
			signal.throwIfAborted();
			return listAvailableModels(runtime, supported, { ...options, signal, allowedModels: this.policy.allowedModels });
		});
	}

	defineAgent(input: AgentDefinitionInput): AgentProfile {
		this.checkOpen();
		const profile = profileFromDefinition(input, "runtime");
		this.registry.define(profile);
		return profile;
	}

	removeAgent(name: string): boolean {
		this.checkOpen();
		return this.registry.remove(name);
	}

	private enqueue(requests: readonly SubagentRequest[], options: RunOptions, offset = 0, concurrency?: number): RunHandle[] {
		this.checkOpen();
		// Bind the role at submission, not when a queued run eventually gets a slot.
		const prepared = requests.map(request => {
			let definition = request.definition;
			let rejection: string | undefined;
			try { definition ??= this.registry.resolve(request.agent, options.cwd, options.projectTrusted); }
			catch (error) { rejection = error instanceof Error ? error.message : "Cannot resolve agent."; }
			return { request: { ...request, definition }, rejection };
		});
		return this.runs.enqueue(prepared, { ...options, parentModel: options.parentModel && { ...options.parentModel } }, offset, concurrency);
	}

	private async execute(job: Job, options: RunOptions): Promise<ChildRunResult> {
		const request = job.request;
		if (!request.definition) return failure(job, job.rejection ?? "Unknown agent.", "validation");
		try {
			if (this.timeoutCeiling && request.timeoutMs && request.timeoutMs > this.timeoutCeiling) {
				throw new PolicyError(`subagent: timeoutMs exceeds host limit (${this.timeoutCeiling}).`);
			}
			const plan = planRun(request.definition, request, { ...options, ...this.policy, signal: job.controller.signal });
			const model = plan.model ?? (plan.parentModel && `${plan.parentModel.provider}/${plan.parentModel.id}`);
			const thinking = plan.thinking ?? (!plan.model ? plan.parentThinking : undefined);
			if (model || thinking) this.runs.update(job, { ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) });
			return executeChild(job, this.runs, this.host, plan, this.limits);
		} catch (cause) {
			return failure(job, cause instanceof Error ? cause.message : "Invalid subagent request.", cause instanceof PolicyError ? "policy" : "validation");
		}
	}

	start(request: SubagentRequest, options: RunOptions, index = 0): RunHandle {
		return this.enqueue([request], options, index)[0]!;
	}

	startMany(requests: readonly SubagentRequest[], options: RunOptions): RunHandle[] {
		return this.enqueue(requests, options);
	}

	async run(index: number, request: SubagentRequest, options: RunOptions): Promise<ChildRunResult> {
		return this.start(request, options, index).promise;
	}

	async runMany(requests: readonly SubagentRequest[], options: RunOptions & { concurrency?: number }): Promise<ChildRunResult[]> {
		const states: RunProgress[] = [];
		const onProgress = options.onUpdate ? (state: RunProgress) => {
			states[state.index] = state;
			options.onProgress?.(state);
			options.onUpdate!(states.filter(Boolean));
		} : options.onProgress;
		const handles = this.enqueue(requests, { ...options, onProgress }, 0, options.concurrency);
		return Promise.all(handles.map(handle => handle.promise));
	}

	async wait(ids: string[] | undefined, options: WaitOptions = {}): Promise<WaitOutcome> {
		return this.runs.wait(ids, { ...options, timeoutMs: options.timeoutMs ?? this.limits.timeoutMs });
	}

	status(ids?: string[]): RunStatus[] { return this.runs.status(ids); }

	async steer(id: string, message: string, signal?: AbortSignal): Promise<void> {
		this.checkOpen();
		if (!message.trim() || message.length > this.policy.maxTaskChars) throw new Error("subagent_steer: message must not be empty or exceed the task limit.");
		const job = this.runs.require(id);
		if (job.result) throw new Error(`Run ${id} has already finished.`);
		if (job.progress.phase !== "prompting" || job.controller.signal.aborted || !job.session?.steer) {
			throw new Error(`Run ${id} is ${job.progress.phase} and not ready for steering.`);
		}
		const child = job.session;
		const lifetime = job.steering ??= new AbortController();
		const signals = [job.controller.signal, lifetime.signal, ...(signal ? [signal] : [])];
		await bounded(signals, this.limits.launchTimeoutMs, `Run ${id}: steering delivery is unknown.`, () => child.steer!(message));
	}

	requestStop(ids?: string[], reason?: string) { return this.runs.stop(ids, reason); }

	stop(ids?: string[], reason?: string): RunStatus[] { return this.requestStop(ids, reason).runs; }

	/** Tree navigation changes the owner without replacing the extension instance. */
	reset(): Promise<void> {
		if (this.closing) return this.closing;
		if (this.resetting) return this.resetting;
		this.scope.abort();
		this.registry.reset();
		this.resetting = this.runs.drain(false).then(() => {
			if (!this.closing) this.scope = new AbortController();
			this.resetting = undefined;
		});
		return this.resetting;
	}

	dispose(): Promise<void> {
		if (this.closing) return this.closing;
		this.scope.abort();
		this.closing = this.shutdown();
		return this.closing;
	}

	private async shutdown(): Promise<void> {
		if (this.resetting) await this.resetting;
		await this.runs.drain(true);
		this.registry.reset?.();
		const hosts = new Set([this.host, this.modelHost]);
		const results = await Promise.all([...hosts].map(host => release(() => host.disposeAll?.())));
		if (results.includes(false)) throw new Error("Subagent host cleanup failed or timed out.");
	}
}
