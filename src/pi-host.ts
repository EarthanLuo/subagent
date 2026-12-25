import { loadPiAiThinkingLevels, resolveExactEffortModel, type ModelRuntimeLike, type SupportedThinkingLevels } from "./models.ts";
import type { ChildSession, ChildSessionEvent, LaunchPlan, SessionHost } from "./types.ts";

type PiModule = any;

let piModule: Promise<PiModule> | undefined;
let sharedRuntime: Promise<any> | undefined;

function loadPi(): Promise<PiModule> {
	piModule ??= import("@earendil-works/pi-coding-agent");
	return piModule;
}

/** One ModelRuntime is shared by every child in this parent process. */
function getRuntime(pi: PiModule): Promise<any> {
	const runtime = sharedRuntime ?? pi.ModelRuntime.create().catch((error: unknown) => {
		sharedRuntime = undefined;
		throw error;
	});
	sharedRuntime = runtime;
	return runtime;
}

/** The same child ModelRuntime used by PiSessionHost launches, for read-only model listing. */
export async function getChildModelRuntime(): Promise<ModelRuntimeLike> {
	const pi = await loadPi();
	return getRuntime(pi);
}

export interface PiHostDeps {
	loadPi?: () => Promise<PiModule>;
	runtime?: () => Promise<ModelRuntimeLike>;
	supportedThinkingLevels?: SupportedThinkingLevels;
}

async function resolveModel(
	pi: PiModule,
	runtime: any,
	plan: LaunchPlan,
	supportedThinkingLevels?: SupportedThinkingLevels,
) {
	if (plan.effort) {
		if (!supportedThinkingLevels) throw new Error("subagent: getSupportedThinkingLevels is unavailable for effort verification.");
		const resolved = await resolveExactEffortModel(runtime, plan.model, plan.thinking, supportedThinkingLevels, plan.signal);
		return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
	}
	if (plan.model) {
		const resolved = pi.resolveCliModel({ cliModel: plan.model, modelRuntime: runtime });
		if (resolved?.error) throw new Error(resolved.error);
		return {
			model: resolved?.model,
			thinkingLevel: plan.thinking ?? resolved?.thinkingLevel,
		};
	}
	if (plan.parentModel) {
		const model = runtime.getModel(plan.parentModel.provider, plan.parentModel.id);
		if (!model) throw new Error(`Parent model ${plan.parentModel.provider}/${plan.parentModel.id} is not available to the subagent runtime.`);
		return {
			model,
			thinkingLevel: plan.thinking ?? plan.parentThinking,
		};
	}
	return { model: undefined, thinkingLevel: plan.thinking };
}

/**
 * Default host: creates a Pi AgentSession in the current process.
 * The SDK is loaded lazily and the session is in-memory, so the engine has no
 * disk state, polling, watcher or background process to manage.
 */
export class PiSessionHost implements SessionHost {
	private readonly live = new Set<ChildSession>();
	private readonly deps: PiHostDeps;

	constructor(deps: PiHostDeps = {}) {
		this.deps = deps;
	}

	async open(plan: LaunchPlan): Promise<ChildSession> {
		if (plan.signal?.aborted) throw plan.signal.reason instanceof Error ? plan.signal.reason : new Error("Subagent launch was aborted.");
		const pi = await (this.deps.loadPi ?? loadPi)();
		const runtime = await (this.deps.runtime ? this.deps.runtime() : getRuntime(pi));
		const supportedThinkingLevels = plan.effort
			? this.deps.supportedThinkingLevels ?? await loadPiAiThinkingLevels()
			: undefined;
		const agentDir = pi.getAgentDir();
		const settingsManager = pi.SettingsManager.create(plan.cwd, agentDir);
		const resourceLoader = new pi.DefaultResourceLoader({
			cwd: plan.cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: !plan.inheritProjectContext,
			...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt } : {}),
			appendSystemPrompt: [],
		});
		await resourceLoader.reload();

		const { model, thinkingLevel } = await resolveModel(pi, runtime, plan, supportedThinkingLevels);
		const { session } = await pi.createAgentSession({
			cwd: plan.cwd,
			agentDir,
			modelRuntime: runtime,
			settingsManager,
			resourceLoader,
			sessionManager: pi.SessionManager.inMemory(plan.cwd),
			sessionStartEvent: { type: "session_start", reason: "startup" },
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(plan.tools ? { tools: plan.tools } : {}),
			...(plan.excludeTools?.length ? { excludeTools: plan.excludeTools } : {}),
		});
		if (plan.signal?.aborted) {
			session.dispose();
			throw plan.signal.reason instanceof Error ? plan.signal.reason : new Error("Subagent launch was aborted.");
		}
		await session.bindExtensions({ mode: "print", onError: () => {} });

		let disposed = false;
		const child: ChildSession = {
			get sessionId() {
				return session.sessionId ?? "";
			},
			get messages() {
				return session.messages ?? [];
			},
			prompt: (text) => session.prompt(text),
			steer: (text) => session.steer(text),
			subscribe: (listener) => session.subscribe((event: unknown) => listener(event as ChildSessionEvent)),
			abort: () => session.abort(),
			dispose: async () => {
				if (disposed) return;
				disposed = true;
				this.live.delete(child);
				session.dispose();
			},
		};
		this.live.add(child);
		return child;
	}

	async disposeAll(): Promise<void> {
		const children = [...this.live];
		await Promise.allSettled(children.map((child) => child.abort()));
		await Promise.allSettled(children.map((child) => child.dispose()));
	}
}
