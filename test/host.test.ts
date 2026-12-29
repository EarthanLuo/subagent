import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { listAvailableModels } from "../src/models.ts";
import { PiSessionHost, type PiHostDeps } from "../src/pi-host.ts";
import { planRun, PolicyError } from "../src/plan.ts";
import type { AgentProfile, ChildMessage, ChildSessionEvent, LaunchPlan } from "../src/types.ts";

type Pi = Awaited<ReturnType<NonNullable<PiHostDeps["loadPi"]>>>;
type CreateOptions = NonNullable<Parameters<Pi["createAgentSession"]>[0]>;
const fixtures = resolve("node_modules/.fixtures");
const secret = "Bearer secret-token https://private.invalid";
const model = { provider: "one", id: "test-model" };
const alternate = { provider: "two", id: "other-model" };
const profile: AgentProfile = {
	name: "worker", description: "", systemPrompt: "Child role instructions", source: "runtime", inheritProjectContext: false,
};
const request = { agent: profile.name, task: "test task" };
function plan(overrides: Partial<LaunchPlan> = {}): LaunchPlan {
	return { agent: profile, request, cwd: fixtures, systemPrompt: profile.systemPrompt, inheritProjectContext: false, ...overrides };
}
function safeFailure(pattern: RegExp) {
	return (error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, pattern);
		assert.doesNotMatch(error.message, /secret-token|private\.invalid/);
		return true;
	};
}

function fakePi(options: { owned?: boolean; models?: typeof model[]; settings?: object } = {}) {
	const catalog = options.models ?? [model, alternate];
	const created: CreateOptions[] = [];
	const calls = { dispose: 0, abort: 0, bind: 0, prompt: 0, init: 0, retire: 0, context: 0 };
	const listeners = new Set<(event: ChildSessionEvent) => void>();
	const runtime = {
		getModels: () => catalog,
		getModel: (provider: string, id: string) => catalog.find((entry) => entry.provider === provider && entry.id === id),
		getAvailable: async (provider?: string) => catalog.filter((entry) => provider === undefined || entry.provider === provider),
		dispose: () => { calls.retire++; },
	};
	const session = {
		sessionId: "id",
		messages: [] as ChildMessage[],
		model,
		thinkingLevel: "off",
		agent: {} as Partial<PiSessionAgent>,
		getCallableToolNames: (): string[] => [],
		async bindExtensions() { calls.bind++; },
		async prompt(_text: string) { calls.prompt++; },
		async steer() {},
		subscribe(listener: (event: ChildSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async abort() { calls.abort++; },
		dispose() { calls.dispose++; listeners.clear(); },
	};
	const pi = {
		getAgentDir: () => fixtures,
		ModelRuntime: {
			async create(config: { allowModelNetwork?: boolean; signal?: AbortSignal }) {
				calls.init++;
				assert.equal(config.allowModelNetwork, false);
				assert.ok(config.signal);
				return runtime;
			},
		},
		SettingsManager: {
			fromStorage: () => ({ getGlobalSettings: () => options.settings ?? {}, drainErrors: () => [], getDefaultTools: () => undefined }),
			inMemory: (settings: unknown, config: unknown) => ({ settings, config }),
		},
		SessionManager: { inMemory: (cwd: string) => ({ cwd }) },
		createExtensionRuntime: () => ({}),
		loadProjectContextFiles: () => { calls.context++; return [{ path: "AGENTS.md", content: "trusted notes" }]; },
		resolveCliModel: (_opts: Parameters<Pi["resolveCliModel"]>[0]): { model?: typeof model; thinkingLevel?: string; error?: string; warning?: string } => ({}),
		async createAgentSession(opts: CreateOptions) {
			created.push(opts);
			session.model = opts.model!;
			session.thinkingLevel = opts.thinkingLevel ?? "medium";
			return { session };
		},
	};
	const host = new PiSessionHost({
		loadPi: async () => pi as unknown as Pi,
		...(options.owned ? {} : { runtime: async () => runtime }),
		supportedThinkingLevels: () => ["off", "high"],
	});
	return { host, pi, runtime, session, calls, created, listeners };
}
type PiSessionAgent = Awaited<ReturnType<Pi["createAgentSession"]>>["session"]["agent"];

test("ordinary child model selection preserves role, parent, and local default choices", async () => {
	const env = fakePi({ settings: { defaultProvider: alternate.provider, defaultModel: alternate.id } });
	const role = { ...profile, model: "one/test-model", thinking: "high" as const };
	const child = await env.host.open(planRun(role, request, { cwd: fixtures, parentModel: alternate }));
	assert.equal(child.model, "one/test-model");
	assert.equal(child.thinking, "high");
	await child.dispose();

	env.pi.resolveCliModel = ({ cliProvider, cliModel }) => {
		assert.equal(cliProvider, "one");
		assert.equal(cliModel, "one/test:low");
		return { model, thinkingLevel: "low" };
	};
	const shorthand = await env.host.open(plan({ model: "one/test:low" }));
	assert.equal(shorthand.model, "one/test-model");
	assert.equal(shorthand.thinking, "low");
	await shorthand.dispose();

	const inherited = await env.host.open(plan({ parentModel: model, parentThinking: "off" }));
	assert.equal(inherited.model, "one/test-model");
	assert.equal(inherited.thinking, "off");
	await inherited.dispose();

	const defaults = await env.host.open(plan());
	assert.equal(defaults.model, "two/other-model");
	assert.equal(defaults.thinking, "medium");
	await env.host.disposeAll();
});

test("model selection fails closed on misses, substitutions, virtual routes, and post-resolution policy", async () => {
	const env = fakePi({ settings: { defaultProvider: "one", defaultModel: "missing" } });
	env.pi.resolveCliModel = () => ({ error: secret });
	await assert.rejects(env.host.open(plan({ model: "missing" })), safeFailure(/subagent_models/));
	env.pi.resolveCliModel = () => ({ model: alternate });
	await assert.rejects(env.host.open(plan({ model: "one/missing" })), safeFailure(/could not be resolved/));
	await assert.rejects(env.host.open(plan({ model: "other", allowedModels: ["one/*"] })), PolicyError);
	env.pi.resolveCliModel = () => ({ model: { provider: "one", id: "missing" }, warning: secret });
	await assert.rejects(env.host.open(plan({ model: "one/missing" })), safeFailure(/could not be resolved/));
	await assert.rejects(env.host.open(plan({ parentModel: { provider: "one", id: "missing" } })), /parent model/);
	await assert.rejects(env.host.open(plan()), /No configured subagent default/);
	await assert.rejects(env.host.open(plan({ model: "two/other-model", thinking: "high", effort: "deep", allowedModels: ["one/*"] })), PolicyError);
	assert.equal(env.created.length, 0);

	for (const settings of [{}, { defaultModel: model.id }, { defaultProvider: model.provider }]) {
		const noDefault = fakePi({ settings });
		noDefault.runtime.getAvailable = async () => assert.fail("must not discover an automatic model");
		await assert.rejects(noDefault.host.open(plan()), /no complete Pi user default/);
		assert.equal(noDefault.created.length, 0);
		await noDefault.host.disposeAll();
	}

	const nested = { provider: "one/nested", id: "model" };
	const virtual = { provider: "one", id: "router", api: "pi-virtual" };
	const routes = fakePi({ models: [nested, virtual, model] });
	await assert.rejects(routes.host.open(plan({ model: "one/router" })), /routing models/);
	await assert.rejects(routes.host.open(plan({ model: "one/nested/model", allowedModels: ["one/*"] })), PolicyError);
	const page = await listAvailableModels(await routes.host.getModelRuntime(), () => ["off"], { allowedModels: ["one/*"] });
	assert.deepEqual(page.models.map((entry) => entry.id), [model.id]);

	const substituted = fakePi();
	const bind = substituted.session.bindExtensions;
	substituted.session.bindExtensions = async () => { await bind(); substituted.session.model = alternate; };
	await assert.rejects(substituted.host.open(plan({ model: "one/test-model" })), /Pi changed the requested child model/);
	assert.equal(substituted.calls.dispose, 1);
	assert.equal(substituted.calls.prompt, 0);
	await Promise.all([env.host.disposeAll(), routes.host.disposeAll(), substituted.host.disposeAll()]);
});

test("bind failure is sanitized and the partial session is disposed once", async () => {
	const env = fakePi();
	env.session.bindExtensions = async () => { throw new Error(secret); };
	await assert.rejects(env.host.open(plan({ model: "one/test-model", thinking: "off" })), safeFailure(/bind the child session/));
	await env.host.disposeAll();
	assert.equal(env.calls.dispose, 1);
	assert.equal(env.calls.prompt, 0);
	assert.equal(env.calls.retire, 0);
});

test("cancellation before and during binding rejects promptly and disposes late sessions once", async () => {
	for (const phase of ["create", "bind"] as const) {
		const env = fakePi();
		const arrived = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<void>();
		if (phase === "create") {
			const create = env.pi.createAgentSession;
			env.pi.createAgentSession = async (opts) => {
				arrived.resolve();
				await pending.promise;
				return create(opts);
			};
		} else {
			env.session.bindExtensions = async () => { arrived.resolve(); await pending.promise; };
		}
		const controller = new AbortController();
		const open = env.host.open(plan({ signal: controller.signal, model: "one/test-model", thinking: "off" }));
		const failure = assert.rejects(open, safeFailure(/stopped/));
		await arrived.promise;
		if (phase === "create") controller.abort(new Error(secret));
		else await env.host.disposeAll();
		await failure;
		assert.equal(env.calls.dispose, phase === "bind" ? 1 : 0);
		pending.resolve();
		await setImmediate();
		assert.equal(env.calls.bind, 0);
		assert.equal(env.calls.prompt, 0);
		assert.equal(env.calls.dispose, 1);
		await env.host.disposeAll();
		assert.equal(env.calls.dispose, 1);
	}
});

test("runtime is shared within a host, not across hosts, and a late owned runtime is retired once", async () => {
	const env = fakePi({ owned: true });
	const second = fakePi({ owned: true });
	const [runtime, sameRuntime, child] = await Promise.all([
		env.host.getModelRuntime(), env.host.getModelRuntime(), env.host.open(plan({ model: "one/test-model", thinking: "off" })),
	]);
	assert.equal(runtime, sameRuntime);
	assert.equal(env.created[0]?.modelRuntime, runtime);
	assert.equal(env.calls.init, 1);
	assert.notEqual(await second.host.getModelRuntime(), runtime);
	await child.dispose();
	assert.equal(env.calls.retire, 0);
	const closing = env.host.disposeAll();
	assert.equal(env.host.disposeAll(), closing);
	await closing;
	assert.equal(env.calls.retire, 1);
	await assert.rejects(env.host.getModelRuntime(), /stopped/);
	await second.host.disposeAll();

	const late = fakePi({ owned: true });
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<typeof late.runtime>();
	late.pi.ModelRuntime.create = async () => { entered.resolve(); return finish.promise; };
	const init = assert.rejects(late.host.getModelRuntime(), /stopped/);
	await entered.promise;
	const disposal = late.host.disposeAll();
	await init;
	finish.resolve(late.runtime);
	await disposal;
	assert.equal(late.calls.retire, 1);
});

test("host rejects tool modifiers, gates tools after abort, and sanitizes SDK failures", async () => {
	const env = fakePi();
	const opts = { model: "one/test-model", thinking: "off" as const };
	for (const name of ["+read", "-bash", "*"]) {
		await assert.rejects(env.host.open(plan({ ...opts, tools: [name] })), PolicyError);
	}
	const controller = new AbortController();
	const child = await env.host.open(plan({ ...opts, signal: controller.signal, tools: [] }));
	assert.deepEqual(env.created[0]?.tools, []);
	env.session.prompt = async () => { throw new Error(secret); };
	await assert.rejects(child.prompt("request"), safeFailure(/subagent_models/));
	const failed = { role: "assistant", stopReason: "error", errorMessage: secret, content: secret };
	env.session.messages.push(failed);
	const seen: ChildSessionEvent[] = [];
	child.subscribe((event) => seen.push(event));
	for (const listener of env.listeners) listener({ type: "message_end", message: failed, error: new Error(secret) });
	assert.doesNotMatch(JSON.stringify({ messages: child.messages, seen }), /secret-token|private\.invalid/);
	assert.match(child.messages[0]!.errorMessage!, /subagent_models/);
	controller.abort();
	assert.equal((await env.session.agent.beforeToolCall!({} as never))?.block, true);
	await assert.rejects(async () => env.session.agent.prepareRequest!({} as never), /stopped/);
	await assert.rejects(child.prompt("late"), /stopped/);
	assert.equal(env.calls.dispose, 1);
	assert.equal(env.listeners.size, 0);
	await env.host.disposeAll();
});

test("the SDK cannot expand a tool policy at binding or later during an attempt", async () => {
	const env = fakePi();
	const readOnly = planRun(profile, request, { cwd: fixtures, readOnly: true, parentModel: model });
	const violations: [LaunchPlan, string][] = [
		[readOnly, "new_executor"],
		[{ ...readOnly, tools: [] }, "read"],
		[{ ...readOnly, excludeTools: ["find"] }, "find"],
	];
	for (const [policy, tool] of violations) {
		env.session.getCallableToolNames = () => [tool];
		await assert.rejects(env.host.open(policy), PolicyError);
	}
	assert.equal(env.calls.dispose, 3);
	assert.equal(env.calls.prompt, 0);
	env.session.getCallableToolNames = () => ["read"];
	const child = await env.host.open(readOnly);
	const check = (name: string) => env.session.agent.beforeToolCall!({ toolCall: { name } } as never);
	assert.equal(await check("read"), undefined);
	assert.equal((await check("powershell"))?.block, true);
	await child.dispose();
	await env.host.disposeAll();
});

test("Pi 1.12 accepts the isolated loader and blocks a budgeted tool before execution", {
	skip: !process.env.PI_MODULES && "Set PI_MODULES to the installed Pi node_modules to run the offline SDK test",
}, async () => {
	const modules = process.env.PI_MODULES!;
	const load = (name: string) => import(pathToFileURL(join(modules, "@earendil-works", name, "dist/index.js")).href);
	const pi: Pi = await load("pi-coding-agent");
	const ai: typeof import("@earendil-works/pi-ai") = await load("pi-ai");
	mkdirSync(fixtures, { recursive: true });
	const cwd = mkdtempSync(join(fixtures, "host-sdk-"));
	const agentDir = join(cwd, "user");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
	const settings = JSON.stringify({
		defaultProvider: "offline", defaultModel: "synthetic", defaultThinkingLevel: "high", defaultTools: ["read"], cacheWarming: "idle",
		retry: { enabled: false, provider: { maxRetries: 2 } }, compaction: { enabled: true },
	});
	const projectSettings = JSON.stringify({ defaultProvider: "wrong", defaultTools: ["+bash"], packages: ["./project-package"] });
	writeFileSync(join(agentDir, "settings.json"), settings);
	writeFileSync(join(cwd, ".pi", "settings.json"), projectSettings);
	writeFileSync(join(cwd, ".pi", "APPEND_SYSTEM.md"), "must not enter child prompt");
	writeFileSync(join(cwd, ".pi", "extensions", "never-load.ts"), "throw new Error('project extension must not load');");
	writeFileSync(join(cwd, "AGENTS.override.md"), "opted-in project context marker");
	const selected = {
		provider: "offline", id: "synthetic", name: "Synthetic model", api: "openai-completions" as const,
		baseUrl: "https://never-contact.invalid", input: ["text" as const], reasoning: false,
		contextWindow: 100_000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const gatewayCollision = { ...selected, provider: "other", id: "offline/missing" };
	let requests = 0;
	let checkAuth: (() => Promise<object>) | undefined;
	const marker = join(cwd, "blocked-write.txt");
	const runtime = {
		getAvailable: async () => [selected],
		getModels: () => [selected, gatewayCollision],
		getModel: () => selected,
		getPhysicalModel: () => selected,
		hasConfiguredAuth: () => !checkAuth,
		checkAuth: () => checkAuth?.(),
		streamSimple() {
			requests++;
			const stream = ai.createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "toolUse", message: {
				role: "assistant", api: selected.api, provider: selected.provider, model: selected.id, stopReason: "toolUse", timestamp: Date.now(),
				content: [{ type: "toolCall", id: "tool-1", name: "write", arguments: { path: marker, content: "unexpected write" } }],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...selected.cost, total: 0 } },
			} });
			return stream;
		},
	};
	const created: Awaited<ReturnType<Pi["createAgentSession"]>>[] = [];
	const host = new PiSessionHost({
		loadPi: async () => ({ ...pi, getAgentDir: () => agentDir, createAgentSession: async (opts) => {
			const session = await pi.createAgentSession(opts);
			created.push(session);
			return session;
		} }),
		runtime: async () => runtime,
	});
	try {
		await assert.rejects(host.open(plan({ cwd, model: "offline/missing", thinking: "off" })), /could not be resolved/);
		assert.equal(created.length, 0);
		const noTools = await host.open(plan({ cwd, tools: [], inheritProjectContext: true }));
		const { session, extensionsResult } = created[0]!;
		assert.deepEqual(session.getActiveToolNames(), []);
		assert.deepEqual(extensionsResult.extensions, []);
		assert.deepEqual(extensionsResult.errors, []);
		assert.deepEqual(session.resourceLoader.getSkills().skills, []);
		assert.deepEqual(session.resourceLoader.getPrompts().prompts, []);
		assert.deepEqual(session.resourceLoader.getAppendSystemPrompt(), []);
		assert.deepEqual(session.resourceLoader.getAgentsFiles().agentsFiles, []);
		assert.equal(session.sessionFile, undefined);
		assert.equal(session.settingsManager.getCacheWarmingMode(), "off");
		assert.equal(session.autoRetryEnabled, false);
		assert.equal(session.settingsManager.getProviderRetrySettings().maxRetries, 0);
		assert.equal(session.autoCompactionEnabled, false);
		assert.equal(noTools.model, "offline/synthetic");
		assert.equal(noTools.thinking, "off"); // Pi clamps ordinary thinking to actual capability.
		assert.doesNotMatch(session.systemPrompt, /opted-in project context marker/);
		await noTools.dispose();

		const preflight = new AbortController();
		const checking = Promise.withResolvers<void>();
		const credentials = Promise.withResolvers<object>();
		checkAuth = () => { checking.resolve(); return credentials.promise; };
		const waiting = await host.open(plan({ cwd, signal: preflight.signal }));
		assert.deepEqual(created[1]!.session.getActiveToolNames(), ["read"]);
		const stoppedPrompt = assert.rejects(waiting.prompt("must not reach the stream"), /stopped/);
		await checking.promise;
		preflight.abort();
		credentials.resolve({});
		await stoppedPrompt;
		assert.equal(requests, 0);
		checkAuth = undefined;

		const controller = new AbortController();
		const child = await host.open(plan({ cwd, model: "offline/synth:off", tools: ["write"], projectTrusted: true, inheritProjectContext: true, signal: controller.signal }));
		assert.equal(child.model, "offline/synthetic");
		assert.match(created[2]!.session.systemPrompt, /opted-in project context marker/);
		let starts = 0;
		child.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				starts++;
				controller.abort(new Error("budget exceeded"));
			}
		});
		await child.prompt("synthetic tool-budget response").catch(safeFailure(/stopped/));
		assert.equal(starts, 1);
		assert.equal(requests, 1);
		assert.equal(existsSync(marker), false);
		assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), settings);
		assert.equal(readFileSync(join(cwd, ".pi", "settings.json"), "utf8"), projectSettings);
	} finally {
		await host.disposeAll();
	}
});
