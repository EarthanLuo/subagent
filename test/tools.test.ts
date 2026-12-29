import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import register from "../index.ts";
import { SubagentEngine } from "../src/engine.ts";
import { decideLaunch } from "../src/plan.ts";
import { decideStop, inspectBranch, operations, type Operation } from "../src/receipts.ts";
import { registerSubagentTool } from "../src/tool.ts";
import type { ChildSessionEvent, LaunchPlan } from "../src/types.ts";

const role = { name: "audit", systemPrompt: "PRIVATE_SYSTEM", readOnly: true, tools: ["bash", "powershell"] };
const task = { agent: role, task: "PRIVATE_TASK" };
const noPrivateText = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /PRIVATE_|RAW_ERROR|secret_url|secret_key/);
function harness() {
	const root = resolve("node_modules/.fixtures");
	mkdirSync(root, { recursive: true });
	const cwd = mkdtempSync(join(root, "tools-"));
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function[]>();
	const plans: LaunchPlan[] = [];
	let catalog = 0, stopped = 0;
	const ctx = { cwd, hasUI: false, mode: "print", model: { provider: "p", id: "main" }, thinkingLevel: "low", isProjectTrusted: () => false };
	const engine = new SubagentEngine({
		registryOptions: { agentDir: cwd },
		modelRuntime: async () => ({
			async getAvailable() {
				catalog++;
				return [{ provider: "p", id: "main", secretKey: "secret_key", baseUrl: "secret_url" }];
			},
		}),
		supportedThinkingLevels: () => ["off", "low"],
		host: {
			async open(plan) {
				plans.push(plan);
				let emit: (event: ChildSessionEvent) => void;
				const message = { role: "assistant", content: plan.request.task === "big" ? "界".repeat(48_000) : "PRIVATE_OUTPUT", stopReason: "stop", usage: { input: 100 } };
				return {
					sessionId: "PRIVATE_SESSION", messages: [message], model: "p/main", thinking: "low",
					subscribe(callback) { emit = callback; return () => {}; },
					async prompt(text) {
						if (text === "hang") return new Promise<void>(() => {});
						emit({ type: "message_end", message });
					},
					async abort() { stopped++; }, dispose() {}, async steer() {},
				};
			},
		},
	});
	const pi = {
		registerTool(tool: any) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); },
		registerCommand(name: string, handler: any) { commands.set(name, handler); },
		on(event: string, callback: Function) { handlers.set(event, [...(handlers.get(event) ?? []), callback]); },
	};
	registerSubagentTool(pi as any, engine);
	const event = async (event: string) => { for (const handler of handlers.get(event) ?? []) await handler({}, ctx); };
	const call = (name: Operation, args: object, signal?: AbortSignal, update?: Function) => tools.get(name).execute("test-id", args, signal, update, ctx);
	return { call, event, plans, tools, commands, ctx, engine, get catalog() { return catalog; }, get stopped() { return stopped; } };
}

test("seven headless tools, one human entry, child registration and live access denied", async () => {
	const h = harness();
	await h.event("session_start");
	assert.deepEqual([...h.tools.keys()].sort(), [...operations].sort());
	assert.deepEqual([...h.commands.keys()], ["subagent-status"]);
	const previous = process.env.PI_SUBAGENT_CHILD;
	try {
		process.env.PI_SUBAGENT_CHILD = "1";
		register({ registerTool: assert.fail, registerCommand: assert.fail } as any);
		for (const name of operations) assert.equal((await h.call(name, task)).isError, true);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	}
	assert.equal(h.plans.length, 0);
	assert.equal(h.catalog, 0);
	const listed = await h.call("subagent_models", {});
	assert.match(listed.content[0].text, /p\/main/);
	noPrivateText(listed);
	assert.equal(h.catalog, 1);
	assert.equal(h.plans.length, 0);
	const defined = await h.call("subagent_agents", { define: role });
	noPrivateText(defined.details);
	const result = await h.call("subagent", { ...task, agent: role.name }, undefined, (part: any) => noPrivateText(part.details));
	assert.equal(result.content[0].text, "PRIVATE_OUTPUT");
	assert.equal(result.details.results[0].model, "p/main");
	assert.equal(result.details.results[0].usage.input, 100);
	noPrivateText(result.details);
	assert.deepEqual(h.plans[0]!.tools, []);
	assert.ok(h.plans[0]!.excludeTools?.includes("powershell"));
	await h.event("session_shutdown");
	assert.equal((await h.call("subagent", task)).isError, true);
	assert.equal(h.plans.length, 1);
});

test("top-level cwd cannot grant itself permission, relative batch paths resolve once, project trust is enforced", async () => {
	const h = harness();
	const projects = join(h.ctx.cwd, ".pi", "agents");
	mkdirSync(projects, { recursive: true });
	writeFileSync(join(projects, "local.md"), "---\nname: local\n---\n\nPRIVATE_ROLE");
	const hidden = await h.call("subagent_agents", {});
	assert.equal(hidden.details.total, 0);
	const missing = await h.call("subagent", { agent: "local", task: "x" });
	assert.equal(missing.details.results[0].errorKind, "validation");
	const outside = mkdtempSync(resolve(h.ctx.cwd, "..", "outside-"));
	symlinkSync(outside, join(h.ctx.cwd, "escape"), process.platform === "win32" ? "junction" : "dir");
	for (const params of [{ ...task, cwd: ".." }, { cwd: "..", tasks: [task] }, { tasks: [{ ...task, cwd: ".." }] }, { ...task, cwd: "escape" }]) {
		const denied = await h.call("subagent", params);
		assert.equal(denied.isError, true);
		assert.equal(denied.details.results[0].errorKind, "policy");
	}
	assert.equal(h.plans.length, 0);
	await h.call("subagent", { cwd: ".pi", tasks: [{ ...task, cwd: "agents", agent: { ...role, inheritProjectContext: true } }] });
	assert.equal(h.plans[0]!.cwd, projects);
	assert.equal(h.plans[0]!.inheritProjectContext, false);
	h.ctx.isProjectTrusted = () => true;
	assert.equal((await h.call("subagent_agents", {})).details.total, 1);
	mkdirSync(join(h.ctx.cwd, "..local"));
	const allowed = await h.call("subagent", { agent: "local", task: "trusted", cwd: "..local" });
	assert.equal(allowed.details.outcome, "completed");
	await h.engine.dispose();
});

test("stop evidence reproduces only the decision; inspecting a supplied branch does not invoke anything", async () => {
	const h = harness();
	const start = await h.call("subagent", { ...task, task: "hang", detached: true });
	const ids = start.details.runIds;
	await tick();
	const status = await h.call("subagent_status", { ids });
	assert.match(status.content[0].text, /prompting.*model:p\/main.*thinking:low/);
	const steer = await h.call("subagent_steer", { id: ids[0], message: "PRIVATE_STEER" });
	const stop = await h.call("subagent_stop", { ids, reason: "PRIVATE_REASON" });
	const wait = await h.call("subagent_wait", { ids });
	assert.equal(wait.isError, true);
	assert.equal(wait.details.completed[0].errorKind, "aborted");
	assert.equal((await h.call("subagent_stop", { ids })).details.outcome, "unchanged");
	const calls = [start, status, steer, stop, wait];
	noPrivateText(calls.map(c => c.details));
	const before = structuredClone(stop.details.before);
	assert.deepEqual(decideStop(before), { requested: ids, unchanged: [] });
	assert.deepEqual(decideStop(before.map((r: any) => ({ ...r, status: "completed" }))).unchanged, ids);
	assert.deepEqual(before, stop.details.before);
	const branch = [
		{ message: { role: "assistant", content: ["a", "b", "c"].map(id => ({ id, type: "toolCall", name: "subagent", arguments: task })) } },
		{ message: { role: "toolResult", toolName: "subagent", toolCallId: "b", details: start.details, isError: false } },
		{ message: { role: "toolResult", toolName: "subagent", toolCallId: "a", isError: true, details: { raw: "RAW_ERROR" } } },
		{ message: { role: "toolResult", toolName: "subagent_stop", toolCallId: "unmatched", isError: false } },
	];
	const evidence = inspectBranch(branch);
	noPrivateText(evidence);
	assert.deepEqual(evidence.map(c => [c.id, c.outcome]), [["a", "error"], ["b", "success"], ["c", "unknown"], ["unmatched", "unknown"]]);
	assert.deepEqual(evidence[1]!.runIds, ids);
	const plan = h.plans[0]!;
	assert.deepEqual(decideLaunch(plan.agent, plan.request, { cwd: "not a real directory" }).tools, []);
	assert.equal(h.catalog, 0);
	assert.equal(h.plans.length, 1);
	assert.equal(h.stopped, 1);
	await h.engine.dispose();
});

test("wait-any identifies both the single finished job and outstanding work in model-visible text", async () => {
	const h = harness();
	const batch = await h.call("subagent", { tasks: [{ ...task, task: "hang" }, task], detached: true });
	const ids = batch.details.runIds;
	const first = await h.call("subagent_wait", { ids, mode: "any", timeoutMs: 500 });
	assert.equal(first.details.completed[0].runId, ids[1]);
	assert.deepEqual(first.details.pending, [ids[0]]);
	assert.ok(first.content[0].text.includes(ids[1]));
	assert.ok(first.content[0].text.includes(`Still pending: ${ids[0]}`));
	assert.equal(h.stopped, 0);
	await h.event("session_shutdown");
});

test("mixed batches retain successes, tool text is bounded, tree change drops handles without replay", async () => {
	const h = harness();
	const result = await h.call("subagent", { tasks: [task, { ...task, effort: "fast" }] });
	assert.equal(result.isError, true);
	assert.equal(result.details.outcome, "partial");
	assert.match(result.content[0].text, /PRIVATE_OUTPUT/);
	noPrivateText(result.details);
	assert.equal(h.plans.length, 1);
	const big = await h.call("subagent", { tasks: [{ ...task, task: "big" }, { ...task, effort: "expert" }] });
	assert.equal(big.details.textTruncated, true);
	assert.ok(Buffer.byteLength(big.content[0].text) <= 50_000);
	assert.ok(big.content[0].text.includes(big.details.runIds[1]));
	assert.equal(big.isError, true);
	assert.equal(h.engine.status(big.details.runIds)[0]!.output?.length, 48_000);
	const job = await h.call("subagent", { ...task, task: "hang", detached: true });
	await tick();
	await h.event("session_tree");
	assert.equal(h.stopped, 1);
	assert.equal((await h.call("subagent_status", { ids: job.details.runIds })).isError, true);
	assert.deepEqual((await h.call("subagent_status", {})).details.runs, []);
	assert.equal(h.plans.length, 3);
	await h.event("session_shutdown");
});

test("retention preserves active work under history pressure and rejects a whole oversized submission", async () => {
	const h = harness();
	const active = await h.call("subagent", { ...task, task: "hang", detached: true });
	const tasks = Array.from({ length: 200 }, () => task);
	assert.equal((await h.call("subagent", { tasks })).isError, true);
	assert.equal(h.plans.length, 1);
	for (let i = 0; i < 2; i++) await h.call("subagent", { tasks: tasks.slice(0, 104) });
	const status = await h.call("subagent_status", {});
	assert.equal(status.details.runs.length, 200);
	assert.equal(status.details.runs[0].runId, active.details.runIds[0]);
	assert.equal(status.details.runs[0].status, "running");
	assert.equal(h.engine.outstanding, 1);
	await h.event("session_shutdown");
});
