import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AgentRegistry, parseAgentMarkdown, profileFromDefinition } from "../src/agents.ts";
import { SubagentEngine } from "../src/engine.ts";
import { planRun } from "../src/plan.ts";
import { registerSubagentTui } from "../src/tui.ts";
import type { ChildSession, ChildSessionEvent, LaunchPlan, SessionHost } from "../src/types.ts";

function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function emptyRegistry(): AgentRegistry {
	const registry = new AgentRegistry({ agentDir: tempDir("subagent-home-") });
	registry.define(profileFromDefinition({ name: "scout", systemPrompt: "scout prompt", tools: ["read", "bash"] }, "runtime"));
	registry.define(profileFromDefinition({ name: "worker", systemPrompt: "worker prompt", tools: ["read", "edit"] }, "runtime"));
	registry.define(profileFromDefinition({ name: "reviewer", systemPrompt: "reviewer prompt", tools: ["read"], readOnly: true }, "runtime"));
	return registry;
}

function fakeProfile() {
	return parseAgentMarkdown("---\nname: test\ndescription: test agent\ntools: read, grep\nthinking: low\n---\n\nYou are a test agent.", "test", "user");
}

class FakeSession implements ChildSession {
	readonly sessionId: string;
	readonly messages: any[] = [];
	private readonly listeners = new Set<(event: ChildSessionEvent) => void>();
	readonly plan: LaunchPlan;
	private releaseAbort: (() => void) | undefined;
	disposed = false;
	aborted = false;
	promptCalls = 0;
	steers: string[] = [];

	constructor(plan: LaunchPlan, sessionId: string) {
		this.plan = plan;
		this.sessionId = sessionId;
	}

	subscribe(listener: (event: ChildSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(event: ChildSessionEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	async prompt(text: string): Promise<void> {
		this.promptCalls += 1;
		this.emit({ type: "tool_execution_start", toolName: "read" });
		if (text.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 30));
		if (text.includes("hang")) await new Promise(() => {});
		if (text.includes("abort-me")) {
			await new Promise<void>((_, reject) => {
				this.releaseAbort = () => reject(new Error("aborted"));
				this.emit({ type: "tool_execution_start", toolName: "bash" });
			});
		}
		if (text.includes("session-error")) throw new Error("prompt failed");
		if (text.includes("retry")) {
			const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "transient" };
			this.messages.push(failed);
			this.emit({ type: "message_end", message: failed });
		}
		const content = this.plan.request.task.includes("fail") ? "" : text.includes("truncated") ? "partial" : `done:${text}`;
		const message = {
			role: "assistant",
			content: content ? [{ type: "text", text: content }] : [],
			stopReason: text.includes("truncated") ? "length" : "stop",
			usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, cost: { total: 0.01 } },
		};
		this.messages.push(message);
		this.emit({ type: "message_end", message });
	}

	async steer(text: string): Promise<void> {
		this.steers.push(text);
	}

	async abort(): Promise<void> {
		this.aborted = true;
		this.releaseAbort?.();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.listeners.clear();
	}
}

class FakeHost implements SessionHost {
	readonly sessions: FakeSession[] = [];
	async open(plan: LaunchPlan): Promise<ChildSession> {
		const session = new FakeSession(plan, `session-${this.sessions.length + 1}`);
		this.sessions.push(session);
		return session;
	}
	async disposeAll(): Promise<void> {
		await Promise.all(this.sessions.map((session) => session.dispose()));
	}
}

test("parses flat frontmatter, lists and prompt body", () => {
	const profile = parseAgentMarkdown(
		"---\nname: custom\ndescription: Custom agent\nmodel: provider/model:high\nthinking: high\ntools:\n  - read\n  - bash\nexcludeTools: edit, write\ninheritProjectContext: true\n---\n\nUse the tools.",
		"fallback",
		"project",
	);
	assert.equal(profile.name, "custom");
	assert.equal(profile.model, "provider/model:high");
	assert.equal(profile.thinking, "high");
	assert.deepEqual(profile.tools, ["read", "bash"]);
	assert.deepEqual(profile.excludeTools, ["edit", "write"]);
	assert.equal(profile.inheritProjectContext, true);
	assert.equal(profile.systemPrompt, "Use the tools.");
});

test("ships no default agents and resolves user, project and runtime precedence", () => {
	const root = tempDir("subagent-agents-");
	const user = path.join(root, "user");
	const project = path.join(root, "project");
	fs.mkdirSync(path.join(user, "agents"), { recursive: true });
	fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(path.join(user, "agents", "mine.md"), "---\nname: mine\ndescription: user\n---\n\nuser");
	fs.writeFileSync(path.join(user, "agents", "shared.md"), "---\nname: shared\ndescription: user\n---\n\nuser");
	fs.writeFileSync(path.join(project, ".pi", "agents", "shared.md"), "---\nname: shared\ndescription: project\n---\n\nproject");
	const registry = new AgentRegistry({ agentDir: user });
	assert.equal(registry.resolve("mine", project).description, "user");
	assert.equal(registry.resolve("shared", project).description, "project");
	registry.define(profileFromDefinition({ name: "shared", description: "runtime", systemPrompt: "runtime" }, "runtime"));
	assert.equal(registry.resolve("shared", project).description, "runtime");
	assert.deepEqual(registry.list(project).map((agent) => agent.name), ["mine", "shared"]);
	assert.throws(() => registry.resolve("missing", project), /Available agents: mine, shared/);
	const empty = new AgentRegistry({ agentDir: tempDir("subagent-empty-") });
	assert.deepEqual(empty.list(tempDir("subagent-project-")), []);
});

test("planRun resolves cwd, agent defaults and request overrides", () => {
	const cwd = tempDir("subagent-plan-");
	const profile = fakeProfile();
	const plan = planRun(profile, { agent: "test", task: "inspect", model: "request/model", thinking: "high" }, {
		cwd,
		parentModel: { provider: "parent", id: "model" },
		parentThinking: "medium",
	});
	assert.equal(plan.cwd, path.resolve(cwd));
	assert.equal(plan.model, "request/model");
	assert.equal(plan.thinking, "high");
	assert.deepEqual(plan.tools, ["read", "grep"]);
	assert.deepEqual(plan.parentModel, { provider: "parent", id: "model" });
	assert.throws(() => planRun(profile, { agent: "test", task: "  " }, { cwd }), /must not be empty/);
	assert.throws(() => planRun(profile, { agent: "test", task: "x", cwd: path.join(cwd, "missing") }, { cwd }), /does not exist/);
	assert.throws(() => planRun(profile, { agent: "test", task: "x", timeoutMs: 0 }, { cwd }), /timeoutMs must be a positive integer/);
});

test("runs one child, reports progress, usage and disposes", async () => {
	const host = new FakeHost();
	const registry = emptyRegistry();
	const engine = new SubagentEngine({ registry, host });
	const events: string[] = [];
	const [result] = await engine.runMany([
		{ agent: "scout", task: "inspect" },
	], { cwd: process.cwd(), onProgress: (state) => events.push(`${state.status}:${state.currentTool ?? "-"}`) });
	assert.equal(result!.exitCode, 0);
	assert.equal(result!.output, "done:inspect");
	assert.equal(result!.usage.input, 10);
	assert.equal(result!.usage.output, 5);
	assert.equal(result!.usage.cost, 0.01);
	assert.equal(result!.turns, 1);
	assert.equal(result!.toolCalls, 1);
	assert.ok(events.includes("running:read"));
	assert.ok(events.includes("completed:-"));
	assert.equal(host.sessions[0]!.disposed, true);
});

test("runs tasks in parallel, preserves order and emits snapshots", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const snapshots: number[] = [];
	const results = await engine.runMany([
		{ agent: "scout", task: "slow one" },
		{ agent: "worker", task: "slow two" },
		{ agent: "reviewer", task: "slow three" },
	], { cwd: process.cwd(), concurrency: 3, onUpdate: (states) => snapshots.push(states.length) });
	assert.deepEqual(results.map((result) => result.index), [0, 1, 2]);
	assert.deepEqual(results.map((result) => result.agent), ["scout", "worker", "reviewer"]);
	assert.deepEqual(results.map((result) => result.output), ["done:slow one", "done:slow two", "done:slow three"]);
	assert.equal(host.sessions.length, 3);
	assert.ok(snapshots.every((count) => count >= 1 && count <= 3));
});

test("validates agent names and reports empty output as failure", async () => {
	const engine = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost() });
	const [unknown] = await engine.runMany([{ agent: "nobody", task: "x" }], { cwd: process.cwd() });
	assert.equal(unknown!.exitCode, 1);
	assert.match(unknown!.error!, /Unknown agent 'nobody'/);
	const [empty] = await engine.runMany([{ agent: "scout", task: "fail" }], { cwd: process.cwd() });
	assert.equal(empty!.exitCode, 1);
	assert.match(empty!.error!, /returned no output/);
	const [thrown] = await engine.runMany([{ agent: "scout", task: "session-error" }], { cwd: process.cwd() });
	assert.equal(thrown!.exitCode, 1);
	assert.match(thrown!.error!, /prompt failed/);
});

test("abort cancels a running child and disposes it", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const controller = new AbortController();
	setTimeout(() => controller.abort(new Error("user cancelled")), 10);
	const [result] = await engine.runMany([{ agent: "scout", task: "abort-me" }], { cwd: process.cwd(), signal: controller.signal });
	assert.equal(result!.exitCode, 1);
	assert.equal(result!.aborted, true);
	assert.match(result!.error!, /user cancelled/);
	assert.equal(host.sessions[0]!.aborted, true);
	assert.equal(host.sessions[0]!.disposed, true);
});

test("times out a non-cooperative child and still disposes it", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const startedAt = Date.now();
	const [result] = await engine.runMany([{ agent: "scout", task: "hang", timeoutMs: 20 }], { cwd: process.cwd() });
	assert.equal(result!.exitCode, 1);
	assert.equal(result!.timedOut, true);
	assert.equal(result!.aborted, undefined);
	assert.match(result!.error!, /timed out after 20ms/);
	assert.equal(host.sessions[0]!.aborted, true);
	assert.equal(host.sessions[0]!.disposed, true);
	assert.ok(Date.now() - startedAt < 1000);
});

test("does not open a child when already aborted", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const controller = new AbortController();
	controller.abort(new Error("already cancelled"));
	const [result] = await engine.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd(), signal: controller.signal });
	assert.equal(result!.exitCode, 1);
	assert.equal(result!.aborted, true);
	assert.match(result!.error!, /already cancelled/);
	assert.equal(host.sessions.length, 0);
});

test("abort during session open never prompts and disposes the late session", async () => {
	class SlowHost extends FakeHost {
		override async open(plan: LaunchPlan): Promise<ChildSession> {
			await new Promise((resolve) => setTimeout(resolve, 20));
			return super.open(plan);
		}
	}
	const host = new SlowHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const controller = new AbortController();
	setTimeout(() => controller.abort(new Error("cancelled during open")), 5);
	const [result] = await engine.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd(), signal: controller.signal });
	assert.equal(result!.exitCode, 1);
	assert.equal(result!.aborted, true);
	assert.match(result!.error!, /cancelled during open/);
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(host.sessions[0]!.promptCalls, 0);
	assert.equal(host.sessions[0]!.disposed, true);
});

test("rejects truncated responses and accepts a successful retry", async () => {
	const engine = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost() });
	const [truncated] = await engine.runMany([{ agent: "scout", task: "truncated" }], { cwd: process.cwd() });
	assert.equal(truncated!.exitCode, 1);
	assert.equal(truncated!.output, "partial");
	assert.match(truncated!.error!, /truncated/);
	const [retried] = await engine.runMany([{ agent: "scout", task: "retry" }], { cwd: process.cwd() });
	assert.equal(retried!.exitCode, 0);
	assert.equal(retried!.output, "done:retry");
});

test("detached run exposes status, wait and completion", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const handle = engine.start({ agent: "scout", task: "slow dynamic", label: "A" }, { cwd: process.cwd() });
	assert.match(handle.id, /^run-/);
	await new Promise((resolve) => setImmediate(resolve));
	const running = engine.status([handle.id])[0]!;
	assert.equal(running.status, "running");
	assert.equal(running.currentTool, "read");
	const outcome = await engine.wait([handle.id], { timeoutMs: 1000 });
	assert.equal(outcome.completed.length, 1);
	assert.equal(outcome.completed[0]!.runId, handle.id);
	assert.equal(outcome.completed[0]!.output, "done:slow dynamic");
	assert.deepEqual(outcome.pending, []);
	assert.equal(engine.status([handle.id])[0]!.status, "completed");
});

test("wait any returns early while other runs remain pending", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const slow = engine.start({ agent: "scout", task: "slow" }, { cwd: process.cwd() });
	const fast = engine.start({ agent: "worker", task: "fast" }, { cwd: process.cwd() });
	const outcome = await engine.wait([slow.id, fast.id], { mode: "any", timeoutMs: 1000 });
	assert.deepEqual(outcome.completed.map((result) => result.runId), [fast.id]);
	assert.deepEqual(outcome.pending, [slow.id]);
	const rest = await engine.wait([slow.id], { timeoutMs: 1000 });
	assert.equal(rest.completed[0]!.runId, slow.id);
});

test("steer reaches a running child and stop aborts it cleanly", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const interactive = engine.start({ agent: "worker", task: "slow work" }, { cwd: process.cwd() });
	await new Promise((resolve) => setImmediate(resolve));
	await engine.steer(interactive.id, "focus on tests");
	assert.deepEqual(host.sessions[0]!.steers, ["focus on tests"]);
	await engine.wait([interactive.id], { timeoutMs: 1000 });

	const hanging = engine.start({ agent: "scout", task: "hang" }, { cwd: process.cwd() });
	await new Promise((resolve) => setImmediate(resolve));
	engine.stop([hanging.id], "changed plan");
	const stopped = await engine.wait([hanging.id], { timeoutMs: 1000 });
	assert.equal(stopped.completed[0]!.exitCode, 1);
	assert.equal(stopped.completed[0]!.aborted, true);
	assert.match(stopped.completed[0]!.error!, /changed plan/);
	assert.equal(host.sessions[1]!.aborted, true);
	assert.equal(host.sessions[1]!.disposed, true);
});

test("wait timeout does not stop runs and unknown ids fail closed", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host });
	const hanging = engine.start({ agent: "scout", task: "hang" }, { cwd: process.cwd() });
	const window = await engine.wait([hanging.id], { timeoutMs: 10 });
	assert.equal(window.timedOut, true);
	assert.deepEqual(window.pending, [hanging.id]);
	assert.deepEqual(window.completed, []);
	engine.stop([hanging.id]);
	await engine.wait([hanging.id], { timeoutMs: 1000 });
	assert.throws(() => engine.status(["missing"]), /Unknown run id/);
	assert.throws(() => engine.stop(["missing"]), /Unknown run id/);
	await assert.rejects(engine.steer("missing", "x"), /Unknown run id/);
});

test("policy restricts cwd roots and model allowlist", async () => {
	const root = tempDir("allowed-root-");
	const outside = tempDir("outside-root-");
	const host = new FakeHost();
	const engine = new SubagentEngine({
		registry: emptyRegistry(),
		host,
		allowedRoots: [root],
		allowedModels: ["allowed/*"],
	});
	const [outsideResult] = await engine.runMany([{ agent: "scout", task: "x", cwd: outside }], { cwd: root });
	assert.equal(outsideResult!.exitCode, 1);
	assert.equal(outsideResult!.errorKind, "policy");
	assert.match(outsideResult!.error!, /outside allowed roots/);
	assert.equal(host.sessions.length, 0);
	const [badModel] = await engine.runMany([{ agent: "scout", task: "x", model: "other/model" }], { cwd: root });
	assert.equal(badModel!.exitCode, 1);
	assert.equal(badModel!.errorKind, "policy");
	const [allowed] = await engine.runMany([{ agent: "scout", task: "x", model: "allowed/model" }], { cwd: root });
	assert.equal(allowed!.exitCode, 0);
});

test("readOnly strips mutating tools from agent config and host policy", () => {
	const cwd = process.cwd();
	const profile = parseAgentMarkdown("---\nname: safe\ntools: read, write, bash, grep\nreadOnly: true\n---\n\nsafe", "safe", "project");
	const plan = planRun(profile, { agent: "safe", task: "x" }, { cwd });
	assert.deepEqual(plan.tools, ["read", "grep"]);
	assert.ok(plan.excludeTools?.includes("bash"));
	assert.ok(plan.excludeTools?.includes("write"));
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host, readOnly: true });
	return engine.runMany([{ agent: "scout", task: "inspect" }], { cwd }).then(() => {
		assert.ok(host.sessions[0]!.plan.excludeTools?.includes("bash"));
		assert.ok(!host.sessions[0]!.plan.tools?.includes("bash"));
	});
});

test("maxConcurrentRuns queues excess runs and drains in order", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: emptyRegistry(), host, maxConcurrentRuns: 1 });
	const first = engine.start({ agent: "scout", task: "slow one" }, { cwd: process.cwd() });
	const second = engine.start({ agent: "worker", task: "slow two" }, { cwd: process.cwd() });
	assert.equal(engine.status([first.id])[0]!.status, "running");
	assert.equal(engine.status([second.id])[0]!.status, "queued");
	const outcome = await engine.wait([first.id, second.id], { timeoutMs: 1000 });
	assert.deepEqual(outcome.completed.map((result) => result.agent), ["scout", "worker"]);
	assert.equal(host.sessions.length, 2);
});

test("enforces task, output and budget caps with classified errors", async () => {
	const capped = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost(), maxOutputChars: 8 });
	const [truncated] = await capped.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(truncated!.exitCode, 0);
	assert.equal(truncated!.outputTruncated, true);
	assert.match(truncated!.output, /truncated/);
	const smallTask = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost(), maxTaskChars: 3 });
	const [tooLong] = await smallTask.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(tooLong!.errorKind, "validation");
	const noTools = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost(), maxToolCalls: 0 });
	const [toolBudget] = await noTools.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(toolBudget!.errorKind, "budget");
	assert.match(toolBudget!.error!, /maxToolCalls/);
	const costCapped = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost(), maxCost: 0.005 });
	const [costBudget] = await costCapped.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(costBudget!.errorKind, "budget");
	assert.match(costBudget!.error!, /maxCost/);
});

test("launch timeout disposes a late session and stall timeout stops idle child", async () => {
	class SlowOpenHost extends FakeHost {
		override async open(plan: LaunchPlan): Promise<ChildSession> {
			await new Promise((resolve) => setTimeout(resolve, 40));
			return super.open(plan);
		}
	}
	const slowHost = new SlowOpenHost();
	const launchLimited = new SubagentEngine({ registry: emptyRegistry(), host: slowHost, launchTimeoutMs: 10 });
	const [launchTimeout] = await launchLimited.runMany([{ agent: "scout", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(launchTimeout!.exitCode, 1);
	assert.equal(launchTimeout!.errorKind, "timeout");
	assert.match(launchTimeout!.error!, /launch timed out/);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(slowHost.sessions[0]!.disposed, true);

	const stallHost = new FakeHost();
	const stallLimited = new SubagentEngine({ registry: emptyRegistry(), host: stallHost, stallTimeoutMs: 15 });
	const [stalled] = await stallLimited.runMany([{ agent: "scout", task: "hang" }], { cwd: process.cwd() });
	assert.equal(stalled!.exitCode, 1);
	assert.equal(stalled!.errorKind, "timeout");
	assert.match(stalled!.error!, /stalled for 15ms/);
	assert.equal(stallHost.sessions[0]!.disposed, true);
});

test("parent can define named and inline agents at runtime", async () => {
	const host = new FakeHost();
	const engine = new SubagentEngine({ registry: new AgentRegistry({ agentDir: tempDir("subagent-home-") }), host });
	const defined = engine.defineAgent({ name: "custom", description: "mine", systemPrompt: "custom prompt", tools: ["read"] });
	assert.equal(defined.source, "runtime");
	const [named] = await engine.runMany([{ agent: "custom", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(named!.exitCode, 0);
	assert.equal(host.sessions[0]!.plan.agent.systemPrompt, "custom prompt");
	const inlineProfile = profileFromDefinition({ name: "inline-only", systemPrompt: "inline prompt", readOnly: true }, "inline");
	const [inline] = await engine.runMany([{ agent: "inline-only", task: "inspect", definition: inlineProfile }], { cwd: process.cwd() });
	assert.equal(inline!.exitCode, 0);
	assert.equal(host.sessions[1]!.plan.agent.source, "inline");
	assert.equal(engine.removeAgent("custom"), true);
	const [missing] = await engine.runMany([{ agent: "custom", task: "inspect" }], { cwd: process.cwd() });
	assert.equal(missing!.errorKind, "validation");
	assert.match(missing!.error!, /Use subagent_agents\(\{ define \}\) to define one/);
	assert.throws(() => profileFromDefinition({ name: "bad", systemPrompt: "  " }, "inline"), /non-empty systemPrompt/);
});

test("tui shows active runs, footer status and manual details", async () => {
	const engine = new SubagentEngine({ registry: emptyRegistry(), host: new FakeHost() });
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, { handler: (...args: any[]) => any }>();
	const pi = {
		on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
		registerCommand: (name: string, options: { handler: (...args: any[]) => any }) => commands.set(name, options),
	};
	const widgets: Array<{ key: string; content: unknown }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const notifications: Array<{ message: string; type: string }> = [];
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: process.cwd(),
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setWidget: (key: string, content: unknown) => widgets.push({ key, content }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			notify: (message: string, type: string) => notifications.push({ message, type }),
		},
	};
	registerSubagentTui(pi as any, engine);
	await handlers.get("session_start")!({}, ctx);
	const handle = engine.start({ agent: "scout", task: "hang tui", label: "TUI" }, { cwd: process.cwd() });
	await new Promise((resolve) => setTimeout(resolve, 320));
	const activeWidget = [...widgets].reverse().find((entry) => entry.key === "subagent-engine" && entry.content !== undefined);
	assert.ok(Array.isArray(activeWidget?.content));
	const activeText = (activeWidget!.content as string[]).join("\n");
	assert.match(activeText, new RegExp(handle.id));
	assert.match(activeText, /running/);
	assert.match(activeText, /tool:read/);
	assert.ok(statuses.some((entry) => entry.text?.includes("1 running")));
	engine.stop([handle.id], "done");
	await engine.wait([handle.id], { timeoutMs: 1000 });
	handlers.get("agent_end")!({}, ctx);
	const doneWidget = [...widgets].reverse().find((entry) => entry.key === "subagent-engine" && entry.content !== undefined);
	const doneText = (doneWidget!.content as string[]).join("\n");
	assert.match(doneText, /failed/);
	assert.match(doneText, /aborted/);
	await commands.get("subagent-status")!.handler("", ctx);
	assert.ok(notifications.some((entry) => entry.message.includes(handle.id) && entry.message.includes("usage:")));
	handlers.get("session_shutdown")!({});
	assert.equal(widgets.at(-1)?.content, undefined);
});
