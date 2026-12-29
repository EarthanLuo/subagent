// Real Pi CLI and AgentSession, isolated settings and loopback-only synthetic completions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { decideStop, inspectBranch } from "../src/receipts.ts";

const cli = process.argv[2];
assert.ok(cli, "Pass the installed Pi dist/bundle/cli.js path");
const dir = mkdtempSync(fileURLToPath(new URL(".pi-smoke-", import.meta.url)));
const extension = fileURLToPath(new URL("../", import.meta.url));
const tools = ["subagent", "subagent_agents", "subagent_models", "subagent_status", "subagent_steer", "subagent_stop", "subagent_wait"];
const agent = { name: "review", systemPrompt: "SYNTHETIC_ROLE: review the fixture.", readOnly: true, tools: ["read", "bash", "powershell", "write"] };
const launch = (label) => ({ agent, label, task: `Review ${label}`, model: "smoke/child", effort: "deep", thinking: "off" });
let longId, lastCall, parentCalls = 0, childCalls = 0, failed, screen = "", exit;
const receipts = [], held = new Set();
const actions = {
	catalog: ["subagent_models", { provider: "smoke" }],
	define: ["subagent_agents", { define: agent }],
	batch: ["subagent", { tasks: [launch("Queue fairness"), launch("Timeout handling"), launch("Model policy")], detached: true }],
	status: ["subagent_status", {}],
	wait: ["subagent_wait", { timeoutMs: 30 }],
	steer: ["subagent_steer", () => ({ id: longId, message: "Check queue order." })],
	stop: ["subagent_stop", () => ({ ids: [longId] })],
	stopped: ["subagent_wait", () => ({ ids: [longId] })],
	foreground: ["subagent", { ...launch("Foreground"), agent: "review" }],
	missing: ["subagent", { ...launch("Not started"), model: "smoke/missing" }],
	inspect: ["subagent_status", {}],
	...Object.fromEntries(["reload", "switch", "tree", "exit"].map(key => [key, ["subagent", { ...launch(key), detached: true }]])),
};
const text = (content) => typeof content === "string" ? content : content.map(part => part.text ?? "").join("");
function complete(res, model, delta, usage = false) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [part, finish_reason] of [[{ role: "assistant" }, null], [delta, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
		const chunk = { id: "fixture", object: "chat.completion.chunk", model, created: 1, choices: [{ index: 0, delta: part, finish_reason }] };
		if (usage && finish_reason) chunk.usage = { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 };
		res.write(`data: ${JSON.stringify(chunk)}\n\n`);
	}
	res.end("data: [DONE]\n\n");
}
const server = createServer(async (req, res) => {
	try {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const { messages, model, tools: declarations } = JSON.parse(raw);
		const last = messages.at(-1);
		assert.equal(req.headers.authorization, "Bearer synthetic");
		assert.equal(req.url, "/v1/chat/completions");
		if (model === "child") {
			childCalls++;
			assert.deepEqual(declarations.map(t => t.function.name), ["read"]);
			assert.match(raw, /SYNTHETIC_ROLE/);
			assert.doesNotMatch(raw, /Run fixture |subagent_models/);
			if (/Queue fairness|reload|switch|tree|exit/.test(text(last.content))) {
				held.add(res);
				res.once("close", () => held.delete(res));
				return;
			}
			complete(res, model, { content: `Checked: ${text(last.content)}. No issues found.` }, true);
			return;
		}
		parentCalls++;
		assert.equal(model, "main");
		assert.deepEqual(declarations.map(t => t.function.name).sort(), tools);
		if (last.role === "tool") {
			assert.equal(last.tool_call_id, lastCall.id);
			const result = text(last.content);
			if (lastCall.key === "batch") longId = result.match(/run-[a-z\d-]+/)?.[0];
			receipts.push({ ...lastCall, result });
			complete(res, model, { content: `DONE_${lastCall.key}_OK` });
		} else {
			const key = text(last.content).replace("Run fixture ", "");
			assert.ok(Object.hasOwn(actions, key), `Unknown fixture ${key}`);
			const [name, args] = actions[key];
			const id = `call_${parentCalls}`;
			lastCall = { id, key, name };
			complete(res, model, { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(typeof args === "function" ? args() : args) } }] });
		}
	} catch (error) { failed ??= error; res.end(); }
});

const shim = `
import { pathToFileURL } from 'node:url';
process.stdin.isTTY = process.stdout.isTTY = true;
Object.assign(process.stdout, { columns: 100, rows: 40 });
process.on('message', columns => { process.stdout.columns = columns; process.stdout.emit('resize'); });
await import(pathToFileURL(process.argv[1]).href);`;
let child;
const log = [];
const plain = () => stripVTControlCharacters(screen).replace(/\s+/g, " ");
async function until(check, label) {
	for (let i = 0; i < 240; i++) {
		if (failed) throw failed;
		if (check()) return;
		if (exit !== undefined) break;
		await delay(50);
	}
	throw new Error(`Missing ${label} (exit=${exit}, parent=${parentCalls}, child=${childCalls}, live=${held.size}). ${plain().slice(-1400)}`);
}
const expect = (marker) => until(() => plain().includes(marker), marker);
async function keys(...parts) {
	screen = "";
	for (const part of parts) { await delay(100); child.stdin.write(part); }
}
const enter = "\r", esc = "\x1b";
async function call(key, pattern) {
	const prompt = `Run fixture ${key}`;
	// A busy Windows pipe can coalesce two writes. Wait for a rendered draft before submitting it.
	await keys(`\x1b[200~${prompt}\x1b[201~`);
	await expect(prompt);
	await keys(enter);
	await expect(`DONE_${key}_OK`);
	const receipt = receipts.at(-1);
	assert.equal(receipt.key, key);
	assert.match(receipt.result, pattern);
}
function capture(name) {
	if (process.env.PI_CAPTURE === "1") writeFileSync(join(dir, `${name}.ansi`), log.join(""));
}
try {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const write = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data));
	write("settings.json", { theme: "dark", packages: [extension], retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" });
	write("models.json", { providers: { smoke: {
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic",
		models: [{ id: "main" }, { id: "child", cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } }],
	} } });
	const env = { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir,
		PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", TERM: "xterm-256color", COLORTERM: "truecolor", TEMP: dir, TMP: dir, TMPDIR: dir };
	for (const key of ["PATH", "SystemRoot", "COMSPEC", "WINDIR"]) if (process.env[key]) env[key] = process.env[key];
	child = spawn(process.execPath, ["--input-type=module", "-e", shim, resolve(cli), "--offline", "--no-approve", "--no-mcp",
		"--no-context-files", "--no-skills", "--no-prompt-templates", "--no-builtin-tools", "--model", "smoke/main"], {
		cwd: dir, env, stdio: ["pipe", "pipe", "pipe", "ipc"],
	});
	for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", data => {
		screen = (screen + data).slice(-131072);
		if (process.env.PI_CAPTURE === "1") log.push(data);
	});
	child.on("exit", (code, signal) => { exit = code ?? signal; });
	child.on("error", error => { failed ??= error; });
	child.stdin.on("error", error => { failed ??= error; });
	console.log(`Isolated Pi smoke: ${dir}`);
	await expect("main");
	await keys("/subagent-status ignored", enter);
	await expect("No subagent runs retained");
	await keys(esc);
	assert.equal(parentCalls, 0);
	await call("catalog", /smoke\/child/);
	await call("define", /Defined agent/);
	await call("batch", /Accepted 3/);
	await until(() => held.size === 1 && childCalls === 3, "three child requests");
	await expect("2 recent");
	await delay(300);
	capture("widget");
	await keys(`/subagent-status ${longId}`, enter);
	await expect("Enter Details");
	await keys(enter);
	await expect("s Steer");
	await keys("x");
	await expect("Stop this run");
	await keys(esc);
	await expect("Esc Back");
	assert.equal(held.size, 1, "Esc must not stop the child");
	await keys("s");
	await expect(`Steer ${longId}`);
	await keys(esc);
	await expect("Esc Back");
	await keys(esc, "\x1b[B", enter);
	await expect("usage:");
	await expect("model: smoke/child");
	await delay(150);
	capture("detail");
	screen = "";
	child.send(32);
	await expect("Esc Back");
	await keys(esc);
	await expect("Subagent runs");
	await keys(esc);
	child.send(100);
	assert.equal(childCalls, 3, "Opening details must never replay a child");
	await call("status", /completed/);
	await call("wait", /timed out/);
	await call("steer", /Steering message sent/);
	await call("stop", /Stop requested/);
	await call("stopped", /Error: .*stopped/i);
	await until(() => !held.size, "stopped request closed");
	await call("foreground", /Checked: Review Foreground/);
	await call("missing", /subagent_models/);
	assert.equal(childCalls, 4);
	for (const [fixture, command] of [["reload", "/reload"], ["switch", "/new"], ["tree", "/tree"], ["exit", "/quit"]]) {
		await call(fixture, /Accepted 1/);
		await until(() => held.size === 1, `live child before ${command}`);
		await keys(command, enter);
		if (fixture === "tree") {
			await expect("filters");
			await keys("inspect_ok");
			await expect("(1/1)");
			await keys(enter);
			await expect("No summary");
			assert.equal(held.size, 1, "browsing the tree must not stop a run");
			await keys(enter);
			await expect("Navigated to selected point");
		}
		await until(() => !held.size, `request closed by ${command}`);
		if (fixture === "exit") break;
		if (fixture === "reload") await expect("Reloaded");
		await delay(500);
		await call("inspect", /No retained runs/);
	}
	await until(() => exit !== undefined, "Pi shutdown");
	assert.equal(exit, 0);
	assert.equal(parentCalls, receipts.length * 2);
	assert.equal(childCalls, 8);
	const sessions = join(dir, "sessions");
	const files = readdirSync(sessions, { recursive: true }).filter(f => f.endsWith(".jsonl"));
	assert.equal(files.length, 2, "only the two parent sessions persist");
	const histories = files.map(file => readFileSync(join(sessions, file), "utf8").trim().split("\n").map(line => JSON.parse(line)));
	// Only follow the last recorded leaf in each session, not its abandoned sibling.
	const evidence = histories.flatMap(history => {
		const byId = new Map(history.map(entry => [entry.id, entry]));
		const branch = [];
		for (let entry = history.at(-1); entry; entry = byId.get(entry.parentId)) branch.push(entry);
		return inspectBranch(branch.reverse());
	});
	assert.equal(evidence.length, receipts.length - 1);
	const entries = histories.flat();
	const results = entries.filter(entry => entry.message?.role === "toolResult").map(entry => entry.message);
	assert.equal(results.length, receipts.length);
	for (const { id, name, key, result } of receipts) {
		const call = entries.find(e => e.message?.role === "assistant" && e.message.content.some(c => c.type === "toolCall" && c.id === id));
		const recorded = results.find(m => m.toolCallId === id);
		assert.ok(call);
		assert.equal(recorded.toolName, name);
		assert.equal(recorded.isError, ["missing", "stopped"].includes(key));
		const observed = evidence.find(item => item.id === id);
		if (key === "tree") assert.equal(observed, undefined, "the abandoned run is not on the active branch");
		else {
			assert.equal(observed.outcome, recorded.isError ? "error" : "success");
			assert.deepEqual(observed.runIds, recorded.details.runIds);
		}
		if (key === "stop") {
			const simulation = decideStop(structuredClone(recorded.details.before));
			assert.deepEqual(simulation.requested, [longId]);
			assert.deepEqual(simulation.requested, recorded.details.requested);
			assert.deepEqual(simulation.unchanged, recorded.details.unchanged);
		}
		assert.equal(text(recorded.content), result);
		assert.doesNotMatch(JSON.stringify(recorded.details), /SYNTHETIC_ROLE|Check queue order|Checked:|Review Queue|Bearer synthetic/);
		if (key === "foreground") assert.equal(recorded.details.results[0].usage.input, 120);
	}
	console.log(`PASS: ${receipts.length} paired results, ${parentCalls} parent + ${childCalls} child loopback requests, no child session files, reload/new/tree/quit closed every held response, ${evidence.length} active-branch records.`);
} catch (error) {
	console.error(error, failed ?? "");
	process.exitCode = 1;
} finally {
	if (child && exit === undefined) child.kill();
	server.closeAllConnections();
	server.close();
}
