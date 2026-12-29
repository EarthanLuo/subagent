import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AgentRegistry, profileFromDefinition } from "../src/agents.ts";
import { SubagentEngine } from "../src/engine.ts";
import {
	formatModelList,
	MODEL_LIST_NOTE,
	MODEL_PAGE_SIZE,
	resolveExactEffortModel,
	type AvailableModelLike,
	type ModelRuntimeLike,
	type SupportedThinkingLevels,
} from "../src/models.ts";
import { PiSessionHost } from "../src/pi-host.ts";
import { asThinkingLevel, planRun } from "../src/plan.ts";
import { detachedRunSummary, requestsFrom } from "../src/requests.ts";
import type { ChildSession, ChildSessionEvent, LaunchPlan, SessionHost } from "../src/types.ts";

function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function emptyRegistry(): AgentRegistry {
	const registry = new AgentRegistry({ agentDir: tempDir("subagent-effort-home-") });
	registry.define(profileFromDefinition({ name: "scout", systemPrompt: "scout prompt", tools: ["read"] }, "runtime"));
	registry.define(profileFromDefinition({ name: "worker", systemPrompt: "worker prompt", tools: ["read", "edit"] }, "runtime"));
	return registry;
}

function baseProfile() {
	return profileFromDefinition({
		name: "scout",
		systemPrompt: "scout prompt",
		model: "role/model",
		thinking: "low",
	}, "runtime");
}

type FakeModel = AvailableModelLike & {
	thinkingLevels: string[];
	secretKey?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
};

function fakeModel(input: Partial<FakeModel> & { provider: string; id: string }): FakeModel {
	return {
		contextWindow: 1000,
		cost: { input: 1, output: 2 },
		thinkingLevels: ["off", "high", "max"],
		secretKey: "SECRET_KEY_VALUE",
		baseUrl: "https://secret.example/v1",
		headers: { Authorization: "Bearer SECRET_KEY_VALUE" },
		...input,
	};
}

const supportedThinkingLevels: SupportedThinkingLevels = (model) => (model as FakeModel).thinkingLevels ?? ["off"];

function fakeRuntime(models: FakeModel[], options: { failGetAvailable?: boolean; failMessage?: string } = {}) {
	const calls: Array<{ provider?: string; signal?: AbortSignal }> = [];
	const runtime = {
		calls,
		chatCalls: 0,
		async getAvailable(provider?: string, callOptions?: { signal?: AbortSignal }) {
			calls.push({ provider, ...(callOptions?.signal ? { signal: callOptions.signal } : {}) });
			if (options.failGetAvailable) throw new Error(options.failMessage ?? "auth failed https://secret.example?key=SECRET_KEY_VALUE");
			return provider === undefined ? models : models.filter((model) => model.provider === provider);
		},
		stream() {
			runtime.chatCalls += 1;
			throw new Error("chat request must not be made");
		},
		complete() {
			runtime.chatCalls += 1;
			throw new Error("chat request must not be made");
		},
	};
	return runtime;
}

class SimpleSession implements ChildSession {
	readonly sessionId: string;
	readonly messages: any[] = [];
	private listeners = new Set<(event: ChildSessionEvent) => void>();
	disposed = false;

	constructor(sessionId: string) {
		this.sessionId = sessionId;
	}

	subscribe(listener: (event: ChildSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async prompt(text: string): Promise<void> {
		if (text.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 25));
		const message = {
			role: "assistant",
			content: [{ type: "text", text: `done:${text}` }],
			stopReason: "stop",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
		};
		this.messages.push(message);
		for (const listener of this.listeners) listener({ type: "message_end", message });
	}

	async steer(): Promise<void> {}

	async abort(): Promise<void> {}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.listeners.clear();
	}
}

class SimpleHost implements SessionHost {
	readonly sessions: SimpleSession[] = [];
	async open(plan: LaunchPlan): Promise<ChildSession> {
		const session = new SimpleSession(`session-${this.sessions.length + 1}`);
		this.sessions.push(session);
		return session;
	}
}

test("effort plan requires explicit exact model and thinking and keeps non-effort defaults", () => {
	const cwd = tempDir("subagent-effort-plan-");
	const profile = baseProfile();
	const options = { cwd, parentModel: { provider: "parent", id: "model" }, parentThinking: "medium" as const };

	const plan = planRun(profile, { agent: "scout", task: "inspect", effort: "expert", model: "provider/model-x", thinking: "max" }, options);
	assert.equal(plan.effort, "expert");
	assert.equal(plan.model, "provider/model-x");
	assert.equal(plan.thinking, "max");

	assert.throws(
		() => planRun(profile, { agent: "scout", task: "inspect", effort: "fast", thinking: "high" }, options),
		/subagent_models/,
	);
	assert.throws(
		() => planRun(profile, { agent: "scout", task: "inspect", effort: "fast", model: "provider/model" }, options),
		/subagent_models/,
	);
	assert.throws(
		() => planRun(profile, { agent: "scout", task: "inspect", effort: "fast", model: "model-without-provider", thinking: "high" }, options),
		/provider\/id/,
	);
	assert.throws(
		() => planRun(profile, { agent: "scout", task: "inspect", effort: "turbo" as any, model: "provider/model", thinking: "high" }, options),
		/invalid effort/,
	);
	assert.throws(
		() => planRun(profile, { agent: "scout", task: "inspect", effort: "fast", model: "denied/model", thinking: "high" }, { ...options, allowedModels: ["allowed/*"] }),
		/not allowed/,
	);

	const plain = planRun(profile, { agent: "scout", task: "inspect" }, options);
	assert.equal(plain.model, "role/model");
	assert.equal(plain.thinking, "low");
	assert.equal(plain.effort, undefined);

	const bare = profileFromDefinition({ name: "bare", systemPrompt: "bare" }, "runtime");
	const inherited = planRun(bare, { agent: "bare", task: "inspect" }, options);
	assert.equal(inherited.model, undefined);
	assert.equal(inherited.thinking, undefined);
	assert.deepEqual(inherited.parentModel, { provider: "parent", id: "model" });
	assert.equal(inherited.parentThinking, "medium");
	assert.equal(asThinkingLevel("max"), "max");
});

test("requestsFrom maps effort per task and rejects top-level effort with tasks", () => {
	const [single] = requestsFrom({ agent: "scout", task: "a", effort: "fast", model: "p/m", thinking: "max" });
	assert.equal(single!.effort, "fast");
	assert.equal(single!.model, "p/m");
	assert.equal(single!.thinking, "max");

	const tasks = requestsFrom({
		tasks: [
			{ agent: "scout", task: "a", effort: "deep", model: "p/m", thinking: "high" },
			{ agent: "worker", task: "b" },
		],
	});
	assert.equal(tasks[0]!.effort, "deep");
	assert.equal(tasks[0]!.model, "p/m");
	assert.equal(tasks[0]!.thinking, "high");
	assert.equal(tasks[1]!.effort, undefined);

	assert.throws(
		() => requestsFrom({ effort: "fast", tasks: [{ agent: "scout", task: "a", model: "p/m", thinking: "high" }] }),
		/top level.*tasks|tasks\[\]/,
	);
});

test("subagent_models listing filters allowedModels exactly, strips secrets, pages and does not cache", async () => {
	const models = [
		fakeModel({ provider: "anthropic", id: "claude", contextWindow: 200000, cost: { input: 3, output: 15 }, thinkingLevels: ["off", "low", "high", "max"] }),
		fakeModel({ provider: "openai", id: "gpt", contextWindow: 128000, cost: { input: 1.25, output: 10 }, thinkingLevels: ["off", "high"] }),
		fakeModel({ provider: "other", id: "hidden", thinkingLevels: ["max"] }),
	];
	const runtime = fakeRuntime(models);
	const engine = new SubagentEngine({
		registry: emptyRegistry(),
		host: new SimpleHost(),
		allowedModels: ["anthropic/*", "openai/*"],
		modelRuntime: async () => runtime as ModelRuntimeLike,
		supportedThinkingLevels,
	});

	const page = await engine.listModels();
	assert.equal(page.total, 2);
	assert.deepEqual(page.models.map((entry) => `${entry.provider}/${entry.id}`), ["anthropic/claude", "openai/gpt"]);
	assert.deepEqual(page.models[0]!.thinkingLevels, ["off", "low", "high", "max"]);
	assert.equal(page.models[0]!.contextWindow, 200000);
	assert.equal(page.models[0]!.inputPerMillion, 3);
	assert.equal(page.models[0]!.outputPerMillion, 15);
	const serialized = JSON.stringify(page);
	assert.ok(!serialized.includes("SECRET_KEY_VALUE"));
	assert.ok(!serialized.includes("https://secret.example"));
	assert.ok(!serialized.includes("Authorization"));
	assert.equal(runtime.chatCalls, 0);

	const exactProvider = await engine.listModels({ provider: "openai" });
	assert.equal(exactProvider.total, 1);
	assert.equal(runtime.calls.at(-1)!.provider, "openai");
	const partialProvider = await engine.listModels({ provider: "open" });
	assert.equal(partialProvider.total, 0);

	const callsBefore = runtime.calls.length;
	models.push(fakeModel({ provider: "openai", id: "gpt-new" }));
	const refreshed = await engine.listModels();
	assert.equal(refreshed.total, 3);
	assert.ok(runtime.calls.length > callsBefore);
	assert.equal(runtime.chatCalls, 0);

	const pagedModels = Array.from({ length: 52 }, (_, index) => fakeModel({
		provider: "p",
		id: `m${String(index).padStart(2, "0")}`,
		contextWindow: 1000,
		cost: { input: 1, output: 2 },
		thinkingLevels: ["off", "max"],
	}));
	const pagedRuntime = fakeRuntime(pagedModels);
	const pagedEngine = new SubagentEngine({
		registry: emptyRegistry(),
		host: new SimpleHost(),
		allowedModels: ["p/*"],
		modelRuntime: async () => pagedRuntime as ModelRuntimeLike,
		supportedThinkingLevels,
	});
	const firstPage = await pagedEngine.listModels();
	assert.equal(firstPage.models.length, MODEL_PAGE_SIZE);
	assert.equal(firstPage.total, 52);
	assert.equal(firstPage.hasMore, true);
	assert.equal(firstPage.nextOffset, 50);
	const formatted = formatModelList(firstPage, { provider: "p" });
	const lines = formatted.text.split("\n");
	assert.match(lines[0]!, /^provider\/id \| thinking \| context \| \$in\/\$out per 1M/);
	assert.equal(lines[1], "p/m00 | off,max | 1000 | $1/$2");
	assert.ok(!lines[1]!.includes("thinking:"));
	assert.ok(!lines[1]!.includes("ctx:"));
	assert.match(formatted.text, /offset 50/);
	assert.match(formatted.text, /More: 2 remaining/);
	assert.ok(formatted.text.includes(MODEL_LIST_NOTE));
	assert.equal(Object.hasOwn(formatted.details, "models"), false);
	assert.equal(formatted.details.total, 52);
	assert.equal(formatted.details.returned, 50);
	assert.equal(formatted.details.hasMore, true);
	assert.equal(formatted.details.nextOffset, 50);
	assert.equal(formatted.details.provider, "p");
	assert.ok(!JSON.stringify(formatted.details).includes("SECRET_KEY_VALUE"));

	const secondPage = await pagedEngine.listModels({ offset: 50 });
	assert.equal(secondPage.models.length, 2);
	assert.equal(secondPage.hasMore, false);
	assert.equal(secondPage.nextOffset, undefined);
	const emptyPage = await pagedEngine.listModels({ provider: "none" });
	assert.match(formatModelList(emptyPage, { provider: "none" }).text, /No available chat models/);
	await assert.rejects(() => pagedEngine.listModels({ offset: -1 }), /offset must be/);
});

test("model discovery initialization errors do not leak credential-bearing errors", async () => {
	const engine = new SubagentEngine({
		registry: emptyRegistry(),
		host: new SimpleHost(),
		modelRuntime: async () => {
			throw new Error("init failed https://secret.example/v1 key=SECRET_KEY_VALUE");
		},
		supportedThinkingLevels,
	});
	await assert.rejects(
		() => engine.listModels(),
		(error: any) => {
			assert.match(error.message, /failed to initialize the child model runtime/);
			assert.match(error.message, /Credential details are not included/);
			assert.ok(!error.message.includes("SECRET_KEY_VALUE"));
			assert.ok(!error.message.includes("https://"));
			return true;
		},
	);
});

test("model discovery errors do not leak credential-bearing errors", async () => {
	const runtime = fakeRuntime([], { failGetAvailable: true, failMessage: "bad https://secret.example/v1 key=SECRET_KEY_VALUE" });
	const engine = new SubagentEngine({
		registry: emptyRegistry(),
		host: new SimpleHost(),
		modelRuntime: async () => runtime as ModelRuntimeLike,
		supportedThinkingLevels,
	});
	await assert.rejects(
		() => engine.listModels(),
		(error: any) => {
			assert.match(error.message, /failed to inspect available child models/);
			assert.match(error.message, /Credential details are not included/);
			assert.ok(!error.message.includes("SECRET_KEY_VALUE"));
			assert.ok(!error.message.includes("https://"));
			return true;
		},
	);
	await assert.rejects(
		() => resolveExactEffortModel(runtime as ModelRuntimeLike, "p/m", "max", supportedThinkingLevels),
		(error: any) => {
			assert.match(error.message, /failed to verify available effort models/);
			assert.ok(!error.message.includes("SECRET_KEY_VALUE"));
			assert.ok(!error.message.includes("https://"));
			return true;
		},
	);
});

test("exact effort resolver uses matching model object, supports max, rejects fuzzy/clamp and forwards signal", async () => {
	const exact = fakeModel({ provider: "p", id: "m-x", thinkingLevels: ["off", "medium", "max"] });
	const shorter = fakeModel({ provider: "p", id: "m", thinkingLevels: ["off", "high"] });
	const runtime = fakeRuntime([exact, shorter]);
	const controller = new AbortController();
	const resolved = await resolveExactEffortModel(runtime as ModelRuntimeLike, "p/m-x", "max", supportedThinkingLevels, controller.signal);
	assert.strictEqual(resolved.model, exact);
	assert.equal(resolved.thinkingLevel, "max");
	assert.strictEqual(runtime.calls.at(-1)!.signal, controller.signal);

	await assert.rejects(() => resolveExactEffortModel(runtime as ModelRuntimeLike, "p/m", "low", supportedThinkingLevels), /not supported/);
	await assert.rejects(() => resolveExactEffortModel(runtime as ModelRuntimeLike, "m-x", "max", supportedThinkingLevels), /not currently available/);
	await assert.rejects(() => resolveExactEffortModel(runtime as ModelRuntimeLike, "p/m-xy", "max", supportedThinkingLevels), /not currently available/);
});

function fakePiEnvironment(availableModels: FakeModel[]) {
	const created: any[] = [];
	const calls = { getAvailable: 0, getModel: 0, resolveCliModel: 0, lastSignal: undefined as AbortSignal | undefined };
	const runtime = {
		async getAvailable(_provider?: string, options?: { signal?: AbortSignal }) {
			calls.getAvailable += 1;
			calls.lastSignal = options?.signal;
			return availableModels;
		},
		getModel() {
			calls.getModel += 1;
			return availableModels[0];
		},
	};
	const session = {
		sessionId: "s1",
		messages: [],
		model: undefined as FakeModel | undefined,
		thinkingLevel: undefined as string | undefined,
		agent: {},
		getCallableToolNames: () => [],
		async prompt() {},
		async steer() {},
		subscribe() {
			return () => {};
		},
		async abort() {},
		dispose() {},
		async bindExtensions() {},
	};
	const pi = {
		getAgentDir: () => tempDir("pi-host-home-"),
		SettingsManager: {
			fromStorage: () => ({ drainErrors: () => [], getGlobalSettings: () => ({}), getDefaultTools: () => undefined }),
			inMemory: () => ({}),
		},
		createExtensionRuntime: () => ({}),
		SessionManager: { inMemory: () => ({}) },
		resolveCliModel: () => {
			calls.resolveCliModel += 1;
			return { model: undefined, error: "resolveCliModel must not be used for effort" };
		},
		createAgentSession: async (options: any) => {
			created.push(options);
			session.model = options.model;
			session.thinkingLevel = options.thinkingLevel;
			return { session };
		},
	} as unknown as Awaited<ReturnType<NonNullable<import("../src/pi-host.ts").PiHostDeps["loadPi"]>>>;
	const host = new PiSessionHost({
		loadPi: async () => pi,
		runtime: async () => runtime as ModelRuntimeLike,
		supportedThinkingLevels,
	});
	return { host, runtime, pi, created, session, calls };
}

test("PiSessionHost verifies effort model and thinking before creating a session", async () => {
	const cwd = tempDir("subagent-effort-host-");
	const profile = baseProfile();
	const exact = fakeModel({ provider: "p", id: "m", thinkingLevels: ["off", "high", "max"] });
	const env = fakePiEnvironment([exact]);
	const controller = new AbortController();
	const plan = planRun(profile, { agent: "scout", task: "inspect", effort: "deep", model: "p/m", thinking: "max" }, { cwd, signal: controller.signal });
	const child = await env.host.open(plan);
	assert.equal(env.created.length, 1);
	assert.strictEqual(env.created[0]!.model, exact);
	assert.equal(env.created[0]!.thinkingLevel, "max");
	assert.equal(env.calls.resolveCliModel, 0);
	assert.equal(env.calls.getModel, 0);
	assert.strictEqual(env.calls.lastSignal, controller.signal);
	await child.dispose();

	const fuzzyPlan = planRun(profile, { agent: "scout", task: "inspect", effort: "deep", model: "p/m-fuzzy", thinking: "max" }, { cwd });
	const fuzzyEnv = fakePiEnvironment([exact]);
	await assert.rejects(() => fuzzyEnv.host.open(fuzzyPlan), /subagent_models/);
	assert.equal(fuzzyEnv.created.length, 0);
	assert.equal(fuzzyEnv.calls.getModel, 0);

	const clampPlan = planRun(profile, { agent: "scout", task: "inspect", effort: "deep", model: "p/m", thinking: "max" }, { cwd });
	const clampEnv = fakePiEnvironment([fakeModel({ provider: "p", id: "m", thinkingLevels: ["off", "high"] })]);
	await assert.rejects(() => clampEnv.host.open(clampPlan), /not supported/);
	assert.equal(clampEnv.created.length, 0);

	const noAuthEnv = fakePiEnvironment([]);
	const noAuthPlan = planRun(profile, { agent: "scout", task: "inspect", effort: "deep", model: "p/m", thinking: "max" }, { cwd });
	await assert.rejects(() => noAuthEnv.host.open(noAuthPlan), /not currently available/);
	assert.equal(noAuthEnv.created.length, 0);
	assert.equal(noAuthEnv.calls.getModel, 0);

	const failingRuntime = {
		async getAvailable() {
			throw new Error("credential failure SECRET_KEY_VALUE https://secret.example");
		},
	};
	const failingHost = new PiSessionHost({
		loadPi: async () => env.pi,
		runtime: async () => failingRuntime as ModelRuntimeLike,
		supportedThinkingLevels,
	});
	await assert.rejects(
		() => failingHost.open(planRun(profile, { agent: "scout", task: "inspect", effort: "deep", model: "p/m", thinking: "max" }, { cwd })),
		(error: any) => {
			assert.match(error.message, /Credential details are not included/);
			assert.ok(!error.message.includes("SECRET_KEY_VALUE"));
			return true;
		},
	);
});

test("PiSessionHost effort failure returns to the parent without model replay", async () => {
	const cwd = tempDir("subagent-effort-replay-");
	const env = fakePiEnvironment([]);
	const engine = new SubagentEngine({ registry: emptyRegistry(), host: env.host });
	const [result] = await engine.runMany([
		{ agent: "scout", task: "inspect", effort: "fast", model: "p/m", thinking: "max" },
	], { cwd });
	assert.equal(result!.exitCode, 1);
	assert.match(result!.error!, /subagent_models/);
	assert.equal(result!.effort, "fast");
	assert.equal(result!.model, "p/m");
	assert.equal(result!.thinking, "max");
	assert.equal(env.calls.getAvailable, 1);
	assert.equal(env.calls.getModel, 0);
});

test("effort trace survives results, status, detached summary, validation failure and queued cancel", async () => {
	const cwd = tempDir("subagent-effort-trace-");
	const engine = new SubagentEngine({ registry: emptyRegistry(), host: new SimpleHost() });
	const handle = engine.start({ agent: "scout", task: "inspect", effort: "standard", model: "p/m", thinking: "high", label: "E" }, { cwd });
	const initialStatus = engine.status([handle.id])[0]!;
	assert.equal(initialStatus.effort, "standard");
	assert.equal(initialStatus.model, "p/m");
	assert.equal(initialStatus.thinking, "high");
	const summary = detachedRunSummary(handle);
	assert.equal(summary.runId, handle.id);
	assert.equal(summary.index, handle.progress.index);
	assert.equal(summary.effort, "standard");
	assert.equal(summary.model, "p/m");
	assert.equal(summary.thinking, "high");
	const outcome = await engine.wait([handle.id], { timeoutMs: 1000 });
	const result = outcome.completed[0]!;
	assert.equal(result.effort, "standard");
	assert.equal(result.model, "p/m");
	assert.equal(result.thinking, "high");
	const finalStatus = engine.status([handle.id])[0]!;
	assert.equal(finalStatus.effort, "standard");
	assert.equal(finalStatus.model, "p/m");
	assert.equal(finalStatus.thinking, "high");

	const plain = engine.start({ agent: "scout", task: "plain" }, { cwd });
	const plainInitial = engine.status([plain.id])[0]!;
	assert.ok(!("effort" in plainInitial));
	assert.ok(!("model" in plainInitial));
	assert.ok(!("thinking" in plainInitial));
	const plainResult = await plain.promise;
	assert.ok(!("effort" in plainResult));
	assert.ok(!("model" in plainResult));
	assert.ok(!("thinking" in plainResult));

	const missingThinking = engine.start({ agent: "scout", task: "bad", effort: "fast", model: "p/m" }, { cwd });
	const missingResult = await missingThinking.promise;
	assert.equal(missingResult.exitCode, 1);
	assert.equal(missingResult.errorKind, "validation");
	assert.match(missingResult.error!, /subagent_models/);
	assert.equal(missingResult.effort, "fast");
	assert.equal(missingResult.model, "p/m");
	assert.ok(!("thinking" in missingResult));
	const missingStatus = engine.status([missingThinking.id])[0]!;
	assert.equal(missingStatus.effort, "fast");
	assert.equal(missingStatus.model, "p/m");

	const queuedEngine = new SubagentEngine({ registry: emptyRegistry(), host: new SimpleHost(), maxConcurrentRuns: 1 });
	const running = queuedEngine.start({ agent: "scout", task: "slow task" }, { cwd });
	const queued = queuedEngine.start({ agent: "scout", task: "queued task", effort: "expert", model: "p/m", thinking: "max" }, { cwd });
	assert.equal(queuedEngine.status([queued.id])[0]!.status, "queued");
	assert.equal(queuedEngine.status([queued.id])[0]!.effort, "expert");
	queuedEngine.stop([queued.id], "cancel queued");
	const queuedResult = await queued.promise;
	assert.equal(queuedResult.exitCode, 1);
	assert.equal(queuedResult.errorKind, "aborted");
	assert.equal(queuedResult.effort, "expert");
	assert.equal(queuedResult.model, "p/m");
	assert.equal(queuedResult.thinking, "max");
	await queuedEngine.wait([running.id], { timeoutMs: 1000 });
});
