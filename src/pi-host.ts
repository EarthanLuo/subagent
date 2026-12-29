import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, ModelRuntime, ResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	isAllowedModel, isDirectChatModel, loadPiAiThinkingLevels, ModelDiscoveryError, modelRefOf, readAvailableModels, resolveExactEffortModel,
	type AvailableModelLike, type ModelRuntimeLike, type SupportedThinkingLevels,
} from "./models.ts";
import { allowsTool, asThinkingLevel, PolicyError } from "./plan.ts";
import type { ChildMessage, ChildSession, ChildSessionEvent, LaunchPlan, SessionHost, ThinkingLevel } from "./types.ts";

type PiModule = Pick<typeof import("@earendil-works/pi-coding-agent"),
	"getAgentDir" | "ModelRuntime" | "SettingsManager" | "SessionManager" | "createExtensionRuntime" |
	"loadProjectContextFiles" | "resolveCliModel" | "createAgentSession">;
type ChildSettings = Pick<ReturnType<SettingsManager["getSettings"]>,
	"defaultProvider" | "defaultModel" | "defaultThinkingLevel" | "modelThinkingLevels" | "defaultTools" | "images" | "retry" | "compaction">;

let piModule: Promise<PiModule> | undefined;
function loadPi(): Promise<PiModule> {
	piModule ??= import("@earendil-works/pi-coding-agent");
	return piModule;
}

export interface PiHostDeps {
	loadPi?: () => Promise<PiModule>;
	/** A runtime owned by the caller, not disposed by this host. */
	runtime?: () => Promise<ModelRuntimeLike>;
	supportedThinkingLevels?: SupportedThinkingLevels;
}

const MODEL_HELP = "Call subagent_models to list available child models and supported thinking levels.";
const REQUEST_ERROR = `Subagent model request failed; check Pi provider authentication or model availability. ${MODEL_HELP}`;
const stopped = () => new Error("Subagent session was stopped.");

const isLiteralTool = (name: string) => /^[a-z][a-z\d_]*$/.test(name);

function readChildSettings(pi: PiModule, agentDir: string): ChildSettings {
	// A read-only storage adapter lets Pi parse settings without even taking a file lock.
	const storage: Parameters<typeof SettingsManager.fromStorage>[0] = {
		withLock(scope, read) {
			let content: string | undefined;
			if (scope === "global") {
				try {
					content = readFileSync(join(agentDir, "settings.json"), "utf8");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			read(content);
		},
	};
	const settings: SettingsManager = pi.SettingsManager.fromStorage(storage, { projectTrusted: false });
	if (settings.drainErrors().length) {
		throw new HostError(`Could not read Pi user settings; check settings.json. ${MODEL_HELP}`);
	}
	const { defaultProvider, defaultModel, defaultThinkingLevel, modelThinkingLevels, images, retry, compaction } = settings.getGlobalSettings();
	const defaultTools = settings.getDefaultTools()?.filter(isLiteralTool);
	const noRetry = retry?.enabled === false;
	return {
		defaultProvider, defaultModel, defaultThinkingLevel, modelThinkingLevels, defaultTools, images,
		retry: noRetry ? { ...retry, provider: { ...retry.provider, maxRetries: 0 } } : retry,
		// Pi's overflow compaction can independently retry a failed or truncated turn.
		compaction: noRetry ? { ...compaction, enabled: false } : compaction,
	};
}

function childResources(pi: PiModule, agentDir: string, plan: LaunchPlan): ResourceLoader {
	// Even DefaultResourceLoader({ noExtensions: true }) can resolve/install packages.
	const extensions = { extensions: [], errors: [], runtime: pi.createExtensionRuntime() };
	const agentsFiles = plan.projectTrusted === true && plan.inheritProjectContext
		? pi.loadProjectContextFiles({ cwd: plan.cwd, agentDir })
		: [];
	return {
		getExtensions: () => extensions,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles }),
		getSystemPrompt: () => plan.systemPrompt || undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

function enforceModelPolicy(model: AvailableModelLike, allowed: LaunchPlan["allowedModels"]): void {
	if (!isDirectChatModel(model)) throw new PolicyError(`Subagents require a direct chat model; routing models are not permitted. ${MODEL_HELP}`);
	if (!isAllowedModel(model, allowed)) {
		throw new PolicyError(`The resolved subagent model is not allowed by policy. ${MODEL_HELP}`);
	}
}

async function resolveModel(pi: PiModule, runtime: ModelRuntimeLike, settings: ChildSettings, plan: LaunchPlan,
	signal: AbortSignal, supportedThinkingLevels?: SupportedThinkingLevels,
): Promise<{ model: AvailableModelLike; thinkingLevel?: ThinkingLevel }> {
	if (plan.effort) {
		const supported = supportedThinkingLevels ?? await loadPiAiThinkingLevels();
		if (signal.aborted) throw stopped();
		return resolveExactEffortModel(runtime, plan.model, plan.thinking, supported, plan.signal ?? signal);
	}
	if (plan.model !== undefined) {
		const text = plan.model.trim();
		const catalog = runtime.getModels?.() ?? [];
		// Prefer a known qualified ID over a gateway's identical bare ID. Provider IDs can themselves contain '/'.
		const exact = catalog.filter((model) => modelRefOf(model) === text);
		if (exact.length > 1) throw new HostError(`The requested subagent model is ambiguous. ${MODEL_HELP}`);
		if (exact[0]) return { model: exact[0], thinkingLevel: plan.thinking };
		const provider = catalog.reduce<string | undefined>((best, { provider }) =>
			text.toLowerCase().startsWith(`${provider.toLowerCase()}/`) && provider.length > (best?.length ?? 0) ? provider : best,
		undefined);
		const resolved = pi.resolveCliModel({ cliModel: text, cliProvider: provider, modelRuntime: runtime as ModelRuntime });
		const model: AvailableModelLike | undefined = resolved?.model;
		// Pi can synthesize an unregistered ID or interpret a missing qualified ID on another provider.
		// Preserve ordinary CLI shorthand and thinking suffixes, but do not allow either fallback.
		const suffixAt = text.lastIndexOf(":");
		const bare = suffixAt >= 0 && asThinkingLevel(text.slice(suffixAt + 1)) ? text.slice(0, suffixAt) : text;
		if (!model || resolved.error || resolved.warning || (provider && model.provider !== provider)
			|| (!provider && bare.includes("/") && model.id.toLowerCase() !== bare.toLowerCase())) {
			throw new HostError(`The requested subagent model could not be resolved. ${MODEL_HELP}`);
		}
		return { model, thinkingLevel: plan.thinking ?? asThinkingLevel(resolved.thinkingLevel) };
	}
	if (plan.parentModel) {
		const { provider, id } = plan.parentModel;
		const model = runtime.getModel?.(provider, id);
		if (!model || model.provider !== provider || model.id !== id) {
			throw new HostError(`The parent model is not available to the subagent runtime. ${MODEL_HELP}`);
		}
		return { model, thinkingLevel: plan.thinking ?? plan.parentThinking };
	}
	// An exact user default is the last explicit choice. Never ask the SDK to auto-select:
	// that path can refresh catalogs over the network or switch providers.
	const { defaultProvider, defaultModel } = settings;
	if (!defaultProvider || !defaultModel) {
		throw new HostError(`No child model was specified and no complete Pi user default is configured. ${MODEL_HELP}`);
	}
	const available = await readAvailableModels(runtime, defaultProvider, signal);
	const model = available.find((model) => model.provider === defaultProvider && model.id === defaultModel);
	if (!model) throw new HostError(`No configured subagent default model is available. ${MODEL_HELP}`);
	return { model, thinkingLevel: plan.thinking };
}

/** Marks errors whose text was authored here rather than supplied by the SDK. */
class HostError extends Error {}

function publicMessage(message: ChildMessage): ChildMessage {
	const { role, stopReason, usage } = message;
	const failed = role === "assistant" && (stopReason === "error" || stopReason === "aborted" || message.errorMessage !== undefined);
	return {
		role, stopReason,
		...(usage ? { usage: {
			input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
			cost: typeof usage.cost === "object" ? usage.cost?.total : usage.cost,
		} } : {}),
		content: failed ? [] : typeof message.content === "string" ? message.content
			: message.content?.filter((part) => part.type === "text").map((part) => ({ type: part.type, text: part.text })),
		...(failed ? { errorMessage: stopReason === "aborted" ? "Subagent model request was aborted." : REQUEST_ERROR } : {}),
	};
}

function publicEvent(event: ChildSessionEvent): ChildSessionEvent {
	const { type, toolName, toolCallId, message, assistantMessageEvent } = event;
	return {
		type, toolName, toolCallId,
		...(message ? { message: publicMessage(message) } : {}),
		...(assistantMessageEvent?.type === "text_delta" && !message?.errorMessage && message?.stopReason !== "error" && message?.stopReason !== "aborted"
			? { assistantMessageEvent: { type: "text_delta", delta: assistantMessageEvent.delta } } : {}),
	};
}

/** Cancellation settles the caller promptly; the opening operation still cleans up any late SDK session. */
async function untilStopped<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	let onAbort!: () => void;
	const cancelled = new Promise<never>((_, reject) => {
		onAbort = () => reject(stopped());
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const result = await Promise.race([operation, cancelled]);
		if (signal.aborted) throw stopped();
		return result;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** Default, in-process Pi host. Each session is ephemeral; each host owns at most one runtime. */
export class PiSessionHost implements SessionHost {
	private readonly live = new Set<ChildSession>();
	private readonly lifetime = new AbortController();
	private readonly deps: PiHostDeps;
	private runtime?: Promise<ModelRuntimeLike>;
	private disposal?: Promise<void>;

	constructor(deps: PiHostDeps = {}) {
		this.deps = deps;
	}

	getModelRuntime(): Promise<ModelRuntimeLike> {
		const { signal } = this.lifetime;
		if (signal.aborted) return Promise.reject(stopped());
		if (!this.runtime) {
			this.runtime = Promise.resolve().then(async () => {
				if (signal.aborted) throw stopped();
				if (this.deps.runtime) return this.deps.runtime();
				const pi = await (this.deps.loadPi ?? loadPi)();
				if (signal.aborted) throw stopped();
				return pi.ModelRuntime.create({ allowModelNetwork: false, signal });
			}).catch(() => {
				this.runtime = undefined;
				throw new HostError(`Failed to initialize the child model runtime; check Pi configuration. Credential details are not included. ${MODEL_HELP}`);
			});
		}
		return untilStopped(this.runtime, signal);
	}

	async open(plan: LaunchPlan): Promise<ChildSession> {
		const signal = plan.signal ? AbortSignal.any([plan.signal, this.lifetime.signal]) : this.lifetime.signal;
		if (signal.aborted) throw stopped();
		return untilStopped(this.openSession(plan, signal), signal);
	}

	private async openSession(plan: LaunchPlan, signal: AbortSignal): Promise<ChildSession> {
		let stage = "load the Pi SDK";
		let cleanup: (() => void) | undefined;
		try {
			if (plan.tools?.some((name) => !isLiteralTool(name))) {
				throw new PolicyError("Subagent tools must be literal built-in tool names; modifiers and patterns are not allowed.");
			}
			const pi = await (this.deps.loadPi ?? loadPi)();
			if (signal.aborted) throw stopped();
			const runtime = await this.getModelRuntime();
			if (signal.aborted) throw stopped();
			stage = "select the child model";
			const agentDir: string = pi.getAgentDir();
			const settings = readChildSettings(pi, agentDir);
			const { model, thinkingLevel } = await resolveModel(pi, runtime, settings, plan, signal, this.deps.supportedThinkingLevels);
			if (signal.aborted) throw stopped();
			enforceModelPolicy(model, plan.allowedModels);
			stage = "create the child session";
			const { session }: { session: AgentSession } = await pi.createAgentSession({
				cwd: plan.cwd,
				agentDir,
				modelRuntime: runtime as ModelRuntime,
				settingsManager: pi.SettingsManager.inMemory({ ...settings, cacheWarming: "off" }, { projectTrusted: false }),
				resourceLoader: childResources(pi, agentDir, plan),
				sessionManager: pi.SessionManager.inMemory(plan.cwd),
				model: model as NonNullable<AgentSession["model"]>,
				thinkingLevel,
				tools: plan.tools,
				excludeTools: plan.excludeTools,
			});
			let disposed = false;
			let disposalFailed = false;
			let child: ChildSession | undefined;
			let aborting: Promise<void> | undefined;
			const abort = () => aborting ??= (async () => { await session.abort(); })().catch(() => {});
			const close = () => {
				if (disposed) return;
				disposed = true;
				signal.removeEventListener("abort", close);
				if (child) {
					this.live.delete(child);
					void abort();
				}
				try { session.dispose(); } catch { disposalFailed = true; }
			};
			cleanup = close;
			if (signal.aborted) throw stopped();
			signal.addEventListener("abort", close, { once: true });
			stage = "bind the child session";
			await session.bindExtensions({ mode: "print" });
			if (signal.aborted) throw stopped();
			const verifySelection = (actual: AvailableModelLike | undefined, level: unknown) => {
				if (!actual) throw new HostError(`Pi did not select a child model. ${MODEL_HELP}`);
				enforceModelPolicy(actual, plan.allowedModels);
				if (actual.provider !== model.provider || actual.id !== model.id || (plan.effort && level !== thinkingLevel)) {
					throw new HostError(`Pi changed the requested child model or effort thinking level. ${MODEL_HELP}`);
				}
			};
			verifySelection(session.model, session.thinkingLevel);
			// Pi can make deferred tools callable without declaring them to the model.
			if (session.getCallableToolNames().some(name => !allowsTool(plan, name))) {
				throw new PolicyError("Pi enabled a child tool outside the launch policy.");
			}
			const ensureLive = () => { if (signal.aborted || disposed) throw stopped(); };
			// Pi awaits tool_execution_start (including our synchronous subscriber) before preparing
			// the tool. A budget abort in that subscriber therefore trips this execution gate.
			const beforeToolCall = session.agent.beforeToolCall;
			session.agent.beforeToolCall = async (context, toolSignal) => {
				const blocked = () => disposed || signal.aborted || toolSignal?.aborted;
				const deny = { block: true, reason: "Subagent tool execution was stopped." };
				if (blocked()) return deny;
				if (!allowsTool(plan, context.toolCall.name)) return { block: true, reason: "Tool denied by the subagent launch policy." };
				const result = await beforeToolCall?.(context, toolSignal);
				return blocked() ? deny : result;
			};
			// SDK prompt preflight (including auth checks) can outlive an abort. Guard the actual
			// provider boundary as well, before Pi can prepare or route a late request.
			const prepareRequest = session.agent.prepareRequest;
			session.agent.prepareRequest = async (request, requestSignal) => {
				ensureLive();
				verifySelection(session.model, session.thinkingLevel);
				const prepared = await prepareRequest?.(request, requestSignal);
				ensureLive();
				verifySelection(prepared?.model ?? session.model, prepared?.thinkingLevel ?? session.thinkingLevel);
				return prepared ?? undefined;
			};
			child = {
				get sessionId() { return session.sessionId; },
				get messages() { return session.messages.map(publicMessage); },
				get model() { return session.model ? modelRefOf(session.model) : undefined; },
				get thinking() { return asThinkingLevel(session.thinkingLevel); },
				async prompt(text) {
					ensureLive();
					try { await session.prompt(text, { expandPromptTemplates: false }); }
					catch { throw signal.aborted || disposed ? stopped() : new Error(REQUEST_ERROR); }
					ensureLive();
					const final = session.messages.findLast((message) => message.role === "assistant");
					if (final?.stopReason === "error" || final?.errorMessage) throw new Error(REQUEST_ERROR);
				},
				async steer(text) {
					ensureLive();
					try { await session.steer(text); }
					catch { throw signal.aborted || disposed ? stopped() : new Error("Subagent could not accept steering."); }
				},
				subscribe(listener) {
					ensureLive();
					try {
						const unsubscribe = session.subscribe((event) => listener(publicEvent(event as ChildSessionEvent)));
						return () => {
							try { unsubscribe(); } catch { throw new Error("Subagent could not unsubscribe from child events."); }
						};
					} catch { throw new Error("Subagent could not subscribe to child events."); }
				},
				abort,
				dispose() {
					close();
					if (disposalFailed) throw new Error("Subagent child session cleanup failed.");
				},
			};
			this.live.add(child);
			return child;
		} catch (error) {
			cleanup?.();
			if (signal.aborted) throw stopped();
			if (error instanceof HostError || error instanceof PolicyError) throw error;
			// Effort resolution has its own safe, actionable diagnostics.
			if (error instanceof ModelDiscoveryError) throw error;
			throw new Error(`Failed to ${stage}. Credential details are not included. ${MODEL_HELP}`);
		}
	}

	disposeAll(): Promise<void> {
		if (!this.disposal) {
			const runtime = this.runtime;
			const children = [...this.live];
			this.disposal = Promise.resolve().then(async () => {
				const cleanup = await Promise.allSettled(children.map(async (child) => child.dispose()));
				if (!this.deps.runtime) {
					const owned = await runtime?.catch(() => undefined); // Failed initialization has no returned runtime.
					try { await owned?.dispose?.(); } catch { throw new Error("Subagent model runtime cleanup failed."); }
				}
				if (cleanup.some((outcome) => outcome.status === "rejected")) throw new Error("Subagent child session cleanup failed.");
			}).finally(() => { this.runtime = undefined; });
			this.lifetime.abort();
		}
		return this.disposal;
	}
}
