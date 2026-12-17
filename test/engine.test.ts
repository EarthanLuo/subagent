import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { AgentRegistry, parseAgentMarkdown } from "../src/agents.ts";
import { SubagentEngine } from "../src/engine.ts";
import { planRun } from "../src/plan.ts";
import type { ChildSession, ChildSessionEvent, LaunchPlan, SessionHost } from "../src/types.ts";

const BUILTIN_DIR = fileURLToPath(new URL("../agents", import.meta.url));

function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function emptyRegistry(): AgentRegistry {
	return new AgentRegistry({ builtinDir: BUILTIN_DIR, agentDir: tempDir("subagent-home-") });
}

function fakeProfile(overrides: Record<string, unknown> = {}) {
	return parseAgentMarkdown("---\nname: test\ndescription: test agent\ntools: read, grep\nthinking: low\n---\n\nYou are a test agent.", "test", "builtin");
}

class FakeSession implements ChildSession {
	readonly sessionId: string;
	readonly messages: any[] = [];
	private readonly listeners = new Set<(event: ChildSessionEvent) => void>();
	private readonly plan: LaunchPlan;
	private releaseAbort: (() => void) | undefined;
	disposed = false;
	aborted = false;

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
		this.emit({ type: "tool_execution_start", toolName: "read" });
		if (text.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 30));
		if (text.includes("abort-me")) {
			await new Promise<void>((_, reject) => {
				this.releaseAbort = () => reject(new Error("aborted"));
				this.emit({ type: "tool_execution_start", toolName: "bash" });
			});
		}
		if (text.includes("session-error")) throw new Error("prompt failed");
		const content = this.plan.request.task.includes("fail") ? "" : `done:${text}`;
		const message = {
			role: "assistant",
			content: content ? [{ type: "text", text: content }] : [],
			stopReason: "stop",
			usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, cost: { total: 0.01 } },
		};
		this.messages.push(message);
		this.emit({ type: "message_end", message });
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

test("discovers builtin and project agents with project precedence", () => {
	const root = tempDir("subagent-agents-");
	const builtin = path.join(root, "builtin");
	const user = path.join(root, "user");
	const project = path.join(root, "project");
	fs.mkdirSync(builtin, { recursive: true });
	fs.mkdirSync(path.join(user, "agents"), { recursive: true });
	fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(path.join(builtin, "worker.md"), "---\nname: worker\ndescription: builtin\n---\n\nbuiltin");
	fs.writeFileSync(path.join(user, "agents", "mine.md"), "---\nname: mine\ndescription: user\n---\n\nuser");
	fs.writeFileSync(path.join(project, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: project\n---\n\nproject");
	const registry = new AgentRegistry({ builtinDir: builtin, agentDir: user });
	const worker = registry.resolve("worker", project);
	assert.equal(worker.description, "project");
	assert.equal(worker.systemPrompt, "project");
	assert.equal(registry.resolve("mine", project).description, "user");
	assert.deepEqual(registry.list(project).map((agent) => agent.name), ["mine", "worker"]);
	assert.throws(() => registry.resolve("missing", project), /Available agents: mine, worker/);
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
