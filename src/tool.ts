import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { AgentDefinitionInput } from "./agents.ts";
import { SubagentEngine } from "./engine.ts";
import { formatModelList } from "./models.ts";
import { asThinkingLevel, parentModelOf } from "./plan.ts";
import { runMetadata, type Operation } from "./receipts.ts";
import { requestsFrom, type SubagentParams } from "./requests.ts";
import { RETENTION, type WaitOptions } from "./runs.ts";
import { schemas } from "./schemas.ts";
import { registerSubagentTui } from "./tui.ts";
import type { ChildRunResult, RunProgress, RunStatus } from "./types.ts";

const MAX_BYTES = 50_000;
const MAX_LINES = 2_000;

function reply(text: string, details: object, isError = false) {
	const clean = stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
	const truncated = Buffer.byteLength(clean) > MAX_BYTES || clean.split("\n", MAX_LINES + 1).length > MAX_LINES;
	let body = clean;
	if (truncated) {
		// The model cannot read details. Even a large first answer must not hide the other handles.
		const ids = "runIds" in details && Array.isArray(details.runIds) ? details.runIds : [];
		const notice = ids.length
			? `\n[Tool text truncated. Query individual IDs or open /subagent-status. Runs: ${ids.join(", ")}]`
			: "\n[Tool text truncated.]";
		const head = Buffer.alloc(MAX_BYTES - Buffer.byteLength(notice));
		const length = head.write(clean);
		body = head.toString("utf8", 0, length).split("\n", MAX_LINES - 1).join("\n") + notice;
	}
	return {
		content: [{ type: "text" as const, text: body }],
		details: { ...details, ...(truncated ? { textTruncated: true } : {}) },
		...(isError ? { isError: true } : {}),
	};
}

function resultText(results: readonly ChildRunResult[], identifySingle = false): string {
	return results.map((result, index) => {
		const body = result.exitCode === 0 ? result.output : `Error: ${result.error ?? "Subagent failed."}\n\n${result.output}`.trim();
		if (!identifySingle && results.length === 1) return body;
		return `## ${index + 1}. ${result.label ?? result.agent} (${result.runId}, ${result.errorKind ?? "completed"})\n\n${body}`;
	}).join("\n\n");
}

function progressText(states: readonly RunProgress[]): string {
	return states.map(state => `${state.index + 1}. ${state.label ?? state.agent}: ${state.status}${state.currentTool ? ` (${state.currentTool})` : ""}`).join("\n");
}

function statusText(runs: readonly RunStatus[], now: number): string {
	if (!runs.length) return "No retained runs.";
	return runs.map(run => {
		const bits = [run.runId, run.label ?? run.agent, run.status];
		if (run.phase && run.status === "running") bits.push(run.phase);
		if (run.effort) bits.push(`effort:${run.effort}`);
		if (run.model) bits.push(`model:${run.model}`);
		if (run.thinking) bits.push(`thinking:${run.thinking}`);
		if (run.currentTool) bits.push(`tool:${run.currentTool}`);
		bits.push(`${run.durationMs ?? Math.max(0, now - run.startedAt)}ms`);
		if (run.usage) bits.push(`turns:${run.turns}`, `tools:${run.toolCalls}`, `${run.usage.input} in/${run.usage.output} out`, `$${run.usage.cost.toFixed(4)}`);
		if (run.error) bits.push(`${run.errorKind ?? "error"}:${run.error}`);
		return bits.join(" · ") + (run.output ? `\n  output: ${run.output.slice(0, 500)}${run.output.length > 500 ? "…" : ""}` : "");
	}).join("\n");
}

function completion(results: ChildRunResult[]) {
	const failures = results.filter(result => result.exitCode !== 0).length;
	return failures === 0 ? "completed" : failures === results.length ? "failed" : "partial";
}

interface Inputs {
	subagent: SubagentParams;
	subagent_agents: { define?: AgentDefinitionInput; remove?: string };
	subagent_models: { provider?: string; offset?: number };
	subagent_wait: Omit<WaitOptions, "signal"> & { ids?: string[] };
	subagent_status: { ids?: string[] };
	subagent_stop: { ids?: string[]; reason?: string };
	subagent_steer: { id: string; message: string };
}

type Reply = ReturnType<typeof reply>;

export function registerSubagentTool(pi: ExtensionAPI, engine = new SubagentEngine()): void {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	let scope = new AbortController();
	const register = <K extends Operation>(name: K, label: string, description: string,
		invoke: (params: Inputs[K], ctx: ExtensionToolContext, signal: AbortSignal | undefined, update?: AgentToolUpdateCallback) => Reply | Promise<Reply>,
		promptGuidelines?: string[],
	) => pi.registerTool({
		name, label, description, parameters: schemas[name], promptSnippet: description.split(".")[0], promptGuidelines,
		renderCall(args, theme) {
			const params = args as Partial<SubagentParams>;
			const count = Array.isArray(params.tasks) ? params.tasks.length : 1;
			const suffix = name === "subagent" ? ` · ${count} task${count === 1 ? "" : "s"}${params.detached ? " · detached" : ""}` : "";
			return {
				render: width => [truncateToWidth(theme.fg("toolTitle", label) + theme.fg("muted", suffix), width)],
				invalidate() {},
			};
		},
		async execute(_id, params, signal, update, ctx) {
			const owner = scope.signal;
			if (process.env.PI_SUBAGENT_CHILD === "1" || owner.aborted || signal?.aborted) {
				return reply("Subagent operation unavailable or cancelled.", { outcome: "cancelled", results: [] }, true);
			}
			try {
				const result = await invoke(params as Inputs[K], ctx, signal, update && (partial => {
					if (!owner.aborted && !signal?.aborted) update(partial);
				}));
				if (!owner.aborted) return result;
			} catch (error) {
				if (!owner.aborted && !signal?.aborted) return reply(error instanceof Error ? error.message : "Subagent operation failed.", { outcome: "failed", results: [] }, true);
			}
			return reply("Subagent operation cancelled. Effects already in progress may have occurred.", { outcome: "cancelled", results: [] }, true);
		},
	});

	register("subagent", "Subagent", "Launch one or parallel child sessions. Use a named or inline agent, detached:true for handles. Tool text is capped at 50 KB or 2000 lines.", async (params, ctx, signal, update) => {
		const requests = requestsFrom(params, ctx.cwd);
		if (requests.length + engine.outstanding > RETENTION) throw new Error(`At most ${RETENTION} outstanding runs. Wait or stop before submitting another batch.`);
		const options = {
			cwd: ctx.cwd, signal, parentModel: parentModelOf(ctx.model), parentThinking: asThinkingLevel(ctx.thinkingLevel),
			projectTrusted: ctx.isProjectTrusted?.() === true,
		};
		if (params.detached) {
			const handles = engine.startMany(requests, options);
			const runIds = handles.map(handle => handle.id);
			const lines = handles.map(({ id, progress: state }) => {
				const trace = [state.effort, state.model, state.thinking && `thinking:${state.thinking}`].filter(Boolean).join(" ");
				return `${id}: ${state.label ?? state.agent} · ${state.status}${trace ? ` [${trace}]` : ""}`;
			});
			return reply(`Accepted ${handles.length} subagent run(s):\n${lines.join("\n")}`, {
				outcome: "accepted", runIds, runs: handles.map(handle => runMetadata(handle.progress)), results: [],
			});
		}
		const results = await engine.runMany(requests, {
			...options,
			onUpdate: update && (states => update(reply(progressText(states), { outcome: "pending", results: states.map(runMetadata) }))),
		});
		const outcome = completion(results);
		return reply(resultText(results), { outcome, runIds: results.map(result => result.runId), results: results.map(runMetadata) }, outcome !== "completed");
	}, [
		"Use subagent for focused parallel or delegated work; define roles with subagent_agents({ define }) or pass inline agent definitions.",
		"For adaptive orchestration launch subagent with detached:true and compose subagent_wait, subagent_status, subagent_steer and subagent_stop. Never replay a partial batch to recover a result.",
		"For effort tasks, call subagent_models on demand, choose effort/model/thinking yourself and pass exact provider/id + thinking. Max support is not model strength.",
	]);

	register("subagent_models", "Subagent Models", "List child models, thinking levels, context and reference prices per million. Up to 50 per page; configured credentials do not prove access or quota. No chat requests.", async (params, _ctx, signal) => {
		if (params.provider !== undefined && !params.provider.trim()) throw new Error("subagent_models: provider must be a non-empty exact provider id.");
		const page = await engine.listModels({ ...params, signal });
		const formatted = formatModelList(page, params);
		return reply(formatted.text, { outcome: "listed", ...formatted.details });
	}, ["Use subagent_models on demand. Permission and quota are checked on the first request, so do not probe repeatedly."]);

	register("subagent_agents", "Subagent Agents", "List, define or remove a runtime agent. No default agents are bundled.", (params, ctx) => {
		if (params.define !== undefined && params.remove !== undefined) throw new Error("subagent_agents: pass either define or remove, not both.");
		if (params.define !== undefined) {
			const { name, source } = engine.defineAgent(params.define);
			return reply(`Defined agent '${name}'.`, { outcome: "defined", agent: { name, source } });
		}
		if (params.remove !== undefined) {
			if (!engine.removeAgent(params.remove)) throw new Error(`No runtime-defined agent '${params.remove}'.`);
			return reply(`Removed agent '${params.remove}'.`, { outcome: "removed", removed: params.remove });
		}
		const agents = engine.registry.list(ctx.cwd, ctx.isProjectTrusted?.() === true);
		const text = agents.map(agent => `${agent.name} (${agent.source})${agent.description ? `: ${agent.description}` : ""}`).join("\n");
		return reply(text || "No agents defined. Use subagent_agents({ define }) or an inline definition.", {
			outcome: "listed", total: agents.length, agents: agents.slice(0, RETENTION).map(({ name, source }) => ({ name: name.slice(0, 80), source })),
		});
	});

	register("subagent_wait", "Subagent Wait", "Wait for selected runs or all active runs. A timeout returns pending ids without stopping them.", async ({ ids, mode, timeoutMs }, _ctx, signal) => {
		const { completed, pending, timedOut, cancelled } = await engine.wait(ids, { mode, timeoutMs, signal });
		const parts = [];
		if (completed.length) parts.push(resultText(completed, ids?.length !== 1));
		if (pending.length) parts.push(`${timedOut ? "Wait timed out; still pending" : "Still pending"}: ${pending.join(", ")}`);
		if (cancelled) parts.push("Wait cancelled; runs continue.");
		const outcome = cancelled ? "cancelled" : timedOut ? "pending" : completed.length ? completion(completed) : "idle";
		return reply(parts.join("\n\n") || "No matching active runs.", {
			outcome, runIds: [...completed.map(run => run.runId), ...pending], completed: completed.map(runMetadata), pending, timedOut, cancelled,
		}, cancelled || completed.some(run => run.exitCode !== 0));
	}, ["Use subagent_wait only when the current turn needs the result; mode any returns as soon as the first selected run settles."]);

	register("subagent_status", "Subagent Status", "Show retained runs, current tools, partial output, timing and usage. Omit ids for all retained runs.", ({ ids }) => {
		const runs = engine.status(ids);
		if (!ids) runs.sort((a, b) => Number(!!a.endedAt) - Number(!!b.endedAt));
		return reply(statusText(runs, Date.now()), { outcome: "listed", runIds: runs.map(run => run.runId), runs: runs.map(runMetadata) });
	});

	register("subagent_steer", "Subagent Steer", "Send a steering message to a running child.", async ({ id, message }, _ctx, signal) => {
		await engine.steer(id, message, signal);
		return reply(`Steering message sent to ${id}.`, { outcome: "sent", runIds: [id] });
	});

	register("subagent_stop", "Subagent Stop", "Stop selected runs or all active runs when ids are omitted.", ({ ids, reason }) => {
		const { runs, requested, unchanged, before } = engine.requestStop(ids, reason);
		const text = [requested.length && `Stop requested for: ${requested.join(", ")}`, unchanged.length && `Already stopping or finished: ${unchanged.join(", ")}`].filter(Boolean).join("\n");
		return reply(text || "No active runs to stop.", {
			outcome: requested.length ? "requested" : "unchanged", before, requested, unchanged,
			runIds: runs.map(run => run.runId), runs: runs.map(runMetadata),
		});
	});

	registerSubagentTui(pi, engine);
	pi.on("session_tree", async () => {
		const previous = scope;
		previous.abort();
		await engine.reset();
		if (scope === previous) scope = new AbortController();
	});
	pi.on("session_shutdown", async () => {
		scope.abort();
		await engine.dispose();
	});
}
