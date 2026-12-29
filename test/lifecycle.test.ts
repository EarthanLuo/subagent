import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { SubagentEngine, type SubagentEngineOptions } from "../src/engine.ts";
import type { ChildMessage, ChildSessionEvent, LaunchPlan } from "../src/types.ts";

const options = { cwd: process.cwd() };
const request = (task: string) => ({ agent: "worker", task });
const done = (content = "finished") => ({ role: "assistant", content, stopReason: "stop", usage: { input: 21, output: 4, cost: { total: 0.3 } } });
function fixture(overrides: SubagentEngineOptions = {}) {
	const sessions: ReturnType<typeof session>[] = [];
	let live = 0, peak = 0, releases = 0;
	function session(plan: LaunchPlan) {
		const pending = Promise.withResolvers<void>();
		const state = {
			sessionId: plan.request.task, messages: [] as ChildMessage[], plan,
			aborts: 0, disposals: 0, unsubscribes: 0, prompts: 0,
			emit: (_event: ChildSessionEvent) => {},
			subscribe(listener: (event: ChildSessionEvent) => void) {
				state.emit = listener; // Deliberately keep a stale callback.
				return () => { state.unsubscribes++; };
			},
			async prompt() { state.prompts++; await pending.promise; },
			async steer() {}, async abort() { state.aborts++; },
			dispose() { live--; state.disposals++; },
			finish(message: ChildMessage = done()) {
				state.messages.push(message);
				state.emit({ type: "message_end", message });
				pending.resolve();
			},
		};
		return state;
	}
	const engine = new SubagentEngine({
		host: {
			async open(plan) {
				peak = Math.max(peak, ++live);
				const child = session(plan);
				sessions.push(child);
				return child;
			},
			async disposeAll() { releases++; },
		},
		...overrides,
	});
	engine.defineAgent({ name: "worker", systemPrompt: "original", readOnly: true });
	return { engine, sessions, get peak() { return peak; }, get live() { return live; }, get releases() { return releases; } };
}

test("one scheduler exposes batch-limited work, bounds all callers, and pins a queued role", async () => {
	const f = fixture({ maxConcurrentRuns: 2 });
	const batch = f.engine.runMany([request("one"), request("two"), request("three")], { ...options, concurrency: 1 });
	const side = f.engine.start(request("four"), options);
	f.engine.defineAgent({ name: "worker", systemPrompt: "replacement" });
	await tick();
	assert.deepEqual(f.engine.status().map(r => r.status), ["running", "queued", "queued", "running"]);
	assert.deepEqual(f.sessions.map(s => s.sessionId), ["one", "four"]);
	f.sessions[0]!.finish();
	await tick();
	assert.equal(f.sessions[2]!.sessionId, "two");
	assert.equal(f.sessions[2]!.plan.systemPrompt, "original");
	assert.ok(f.sessions[2]!.plan.excludeTools?.includes("powershell"));
	const targets = f.engine.status().slice(1, 3).map(r => r.runId);
	assert.throws(() => f.engine.stop([...targets, "missing"]), /Unknown/);
	assert.throws(() => f.engine.stop([]));
	assert.equal(f.sessions[2]!.aborts, 0);
	const first = f.engine.requestStop([...targets, ...targets]);
	assert.deepEqual(first.requested, targets);
	assert.deepEqual(f.engine.requestStop(targets).unchanged, targets);
	f.sessions[1]!.finish();
	assert.equal((await side.promise).exitCode, 0);
	assert.deepEqual((await batch).map(r => r.errorKind), [undefined, "aborted", "aborted"]);
	assert.equal(f.sessions.length, 3);
	assert.equal(f.peak, 2);
	assert.equal(f.live, 0);
	await f.engine.dispose();
});

test("queued signal cancellation settles without a free slot; aborted batches never open", async () => {
	const f = fixture({ maxConcurrentRuns: 1 });
	const busy = f.engine.start(request("busy"), options);
	const owner = new AbortController();
	const tasks = Array.from({ length: 25 }, (_, i) => request(String(i)));
	const pending = f.engine.startMany(tasks, { ...options, signal: owner.signal });
	assert.equal(getEventListeners(owner.signal, "abort").length, 1);
	owner.abort();
	assert.equal(f.engine.outstanding, 1);
	assert.ok(pending.every(job => job.result?.aborted));
	assert.equal(getEventListeners(owner.signal, "abort").length, 0);
	await f.engine.dispose();
	assert.equal((await busy.promise).errorKind, "aborted");
	assert.equal(f.sessions.length, 1);
	assert.equal(f.sessions[0]!.prompts, 0);
	assert.equal(f.sessions[0]!.disposals, 1);
	const fresh = fixture();
	const rejected = await fresh.engine.runMany(tasks, { ...options, signal: owner.signal });
	assert.ok(rejected.every(r => r.aborted));
	assert.equal(fresh.sessions.length, 0);
	await fresh.engine.dispose();
});

test("wait cancellation and repeated deadlines remove listeners without stopping the child", async () => {
	const { engine, sessions } = fixture();
	const handle = engine.start(request("pending"), options);
	const owner = new AbortController();
	for (let i = 0; i < 4; i++) {
		const timeout = await engine.wait([handle.id, handle.id], { mode: "any", signal: owner.signal, timeoutMs: 2 });
		assert.deepEqual(timeout.pending, [handle.id]);
		assert.equal(timeout.timedOut, true);
		assert.equal(getEventListeners(owner.signal, "abort").length, 0);
	}
	const wait = engine.wait(undefined, { signal: owner.signal });
	owner.abort();
	assert.equal((await wait).cancelled, true);
	assert.equal(getEventListeners(owner.signal, "abort").length, 0);
	assert.equal(sessions[0]!.aborts, 0);
	sessions[0]!.finish();
	assert.equal((await handle.promise).exitCode, 0);
	await engine.dispose();
});

test("overlapping tool progress, usage and streaming are live; late events cannot change a stopped run", async () => {
	const { engine, sessions } = fixture({ stallTimeoutMs: 100 });
	let updates = 0;
	const job = engine.start(request("stream"), { ...options, onProgress() { updates++; throw new Error("observer failed"); } });
	await tick();
	const child = sessions[0]!;
	child.emit({ type: "tool_execution_start", toolName: "read", toolCallId: "a" });
	child.emit({ type: "tool_execution_start", toolName: "find", toolCallId: "b" });
	child.emit({ type: "tool_execution_end", toolName: "find", toolCallId: "b" });
	assert.equal(engine.status()[0]!.currentTool, "read");
	child.emit({ type: "tool_execution_end", toolName: "read", toolCallId: "a" });
	child.emit({ type: "message_end", message: done("initial") });
	child.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "live" } });
	const [state] = engine.status();
	assert.equal(state!.currentTool, undefined);
	assert.equal(state!.toolCalls, 2);
	assert.equal(state!.output, "live");
	assert.equal(state!.cost, 0.3);
	state!.usage!.input = 0;
	engine.stop();
	const result = await job.promise;
	assert.equal(result.usage.input, 21);
	assert.equal(result.output, "");
	const count = updates;
	child.finish(done("too late"));
	await tick();
	assert.equal(updates, count);
	assert.equal(engine.status()[0]!.output, undefined);
	assert.equal(child.aborts, 1);
	assert.equal(child.disposals, 1);
	assert.equal(child.unsubscribes, 1);
	await engine.dispose();
});

test("terminal anomalies and cleanup exceptions fail closed without wedging the next run", async () => {
	const f = fixture({ maxConcurrentRuns: 1 });
	const jobs = f.engine.startMany(["unsubscribe", "dispose", "unfinished", "ok"].map(request), options);
	f.sessions[0]!.subscribe = () => () => { throw new Error("unsubscribe failure"); };
	await tick();
	f.sessions[0]!.finish();
	await tick();
	assert.equal(f.sessions[0]!.disposals, 1);
	f.sessions[1]!.dispose = () => { throw new Error("fixture failure"); };
	f.sessions[1]!.finish();
	await tick();
	f.sessions[2]!.finish({ ...done("intermediate"), stopReason: "toolUse" });
	await tick();
	f.sessions[3]!.finish();
	assert.deepEqual((await Promise.all(jobs.map(j => j.promise))).map(r => r.exitCode), [1, 1, 1, 0]);
	assert.equal(f.engine.outstanding, 0);
	await f.engine.dispose();
});

test("timeout ceilings, turn budgets, role trust and immutable host policy cannot be relaxed by an input", async () => {
	const allowedModels = ["ok/*"];
	const f = fixture({ allowedModels, timeoutMs: 5000, maxTurns: 1 });
	allowedModels.push("bad/*");
	const model = "ok/model";
	const input = { ...request("budget"), model };
	const invalid = await f.engine.runMany([{ ...input, timeoutMs: 9000 }, { ...input, model: "bad/model" }], { ...options, allowedModels } as any);
	assert.deepEqual(invalid.map(r => r.errorKind), ["policy", "policy"]);
	assert.equal(f.sessions.length, 0);
	const job = f.engine.start(input, options);
	await tick();
	f.sessions[0]!.emit({ type: "message_end", message: done() });
	f.sessions[0]!.emit({ type: "turn_start" });
	assert.equal((await job.promise).errorKind, "budget");
	assert.equal(f.sessions[0]!.aborts, 1);
	await f.engine.dispose();
});

test("unresponsive steering and model discovery detach on shutdown without retrying", async () => {
	let steers = 0, listings = 0;
	const f = fixture({
		modelRuntime: async () => ({ async getAvailable() { listings++; return new Promise<never>(() => {}); } }),
		supportedThinkingLevels: () => ["off"],
	});
	const listing = assert.rejects(f.engine.listModels(), /cancelled/);
	const job = f.engine.start(request("active"), options);
	await tick();
	f.sessions[0]!.steer = async () => { steers++; await new Promise(() => {}); };
	const steering = assert.rejects(f.engine.steer(job.id, "adjust"), /unknown/);
	await f.engine.dispose();
	await Promise.all([listing, steering]);
	assert.equal(steers, 1);
	assert.equal(listings, 1);
});

test("a budget abort during cleanup cannot be stopped twice or hide a failed release", async () => {
	const f = fixture({ maxToolCalls: 0 });
	const job = f.engine.start(request("budget"), options);
	await tick();
	const child = f.sessions[0]!;
	child.dispose = () => { throw new Error("private failure"); };
	child.emit({ type: "tool_execution_start", toolName: "write" });
	assert.equal(f.engine.status()[0]!.phase, "stopping");
	assert.deepEqual(f.engine.requestStop([job.id]).unchanged, [job.id]);
	const result = await job.promise;
	assert.equal(result.errorKind, "budget");
	assert.equal(child.aborts, 1);
	assert.match(result.error!, /maxToolCalls.*unconfirmed/);
	assert.doesNotMatch(result.error!, /private failure/);
	await f.engine.dispose();
});

test("a hanging asynchronous dispose fails explicitly and cannot strand a slot", async () => {
	const f = fixture({ maxConcurrentRuns: 1 });
	const job = f.engine.start(request("hung cleanup"), options);
	await tick();
	f.sessions[0]!.dispose = () => new Promise<never>(() => {});
	f.sessions[0]!.finish();
	const result = await job.promise;
	assert.equal(result.exitCode, 1);
	assert.match(result.error!, /unconfirmed/);
	assert.equal(f.engine.outstanding, 0);
	await f.engine.dispose();
});

test("reset invalidates IDs and roles; shutdown drains once, clears pending work and closes admission", async () => {
	const f = fixture({ maxConcurrentRuns: 1 });
	const first = f.engine.startMany([request("active"), request("queue")], options);
	await tick();
	const wait = f.engine.wait(undefined);
	await f.engine.reset();
	assert.ok((await wait).completed.every(r => r.aborted));
	assert.equal(f.live, 0);
	assert.deepEqual(f.engine.status(), []);
	assert.throws(() => f.engine.status([first[0]!.id]));
	assert.equal((await f.engine.run(0, request("removed"), options)).errorKind, "validation");
	f.engine.defineAgent({ name: "worker", systemPrompt: "new" });
	const second = f.engine.start(request("active"), options);
	assert.notEqual(first[0]!.id, second.id);
	await tick();
	await Promise.all([f.engine.dispose(), f.engine.dispose()]);
	assert.equal(f.releases, 1);
	assert.equal(f.live, 0);
	assert.equal(f.sessions.length, 2);
	assert.ok(f.sessions.every(s => s.disposals === 1 && s.unsubscribes === 1));
	assert.throws(() => f.engine.start(request("late"), options), /closed/);
	assert.equal(f.engine.outstanding, 0);
});
