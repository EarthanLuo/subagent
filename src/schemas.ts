import { Type } from "typebox";
import { EFFORT_LEVELS, MAX_TIMER_MS, THINKING_LEVELS } from "./plan.ts";
import { RETENTION } from "./runs.ts";

const optional = (description: string, maxLength = 256) => Type.Optional(Type.String({ description, minLength: 1, maxLength }));
const thinking = Type.Optional(Type.String({ enum: [...THINKING_LEVELS], description: "Thinking level supported by the chosen model." }));
const model = optional("Model reference (provider/id, optionally :thinking without effort).");
const timeoutMs = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS, description: "Wall-clock timeout in milliseconds." }));
const ids = Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { minItems: 1, maxItems: RETENTION }));
const tools = (description: string) => Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { description, maxItems: 100 }));
const closed = { additionalProperties: false };
const definition = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 80 }),
	description: optional("What this agent is for.", 1000),
	systemPrompt: Type.String({ minLength: 1, maxLength: 100_000 }),
	tools: tools("Literal tool allowlist; [] disables all tools."),
	excludeTools: tools("Tool denylist."),
	model, thinking,
	readOnly: Type.Optional(Type.Boolean({ description: "Exclude command execution and mutating tools." })),
	inheritProjectContext: Type.Optional(Type.Boolean({ description: "Load context files in trusted projects." })),
}, closed);
const agent = Type.Union([Type.String({ minLength: 1, maxLength: 80, description: "Registered agent name." }), definition]);
const task = Type.String({ minLength: 1, maxLength: 100_000, description: "Complete task for a fresh child session." });
const options = {
	cwd: optional("Working directory under the session root. A task cwd is relative to the batch cwd.", 4096),
	model, thinking,
	effort: Type.Optional(Type.String({ enum: [...EFFORT_LEVELS], description: "Parent-selected tier. Requires explicit exact provider/id and thinking." })),
	label: optional("Short display label.", 80), timeoutMs,
};

export const schemas = {
	subagent: Type.Object({
		agent: Type.Optional(agent), task: Type.Optional(task), ...options,
		tasks: Type.Optional(Type.Array(Type.Object({ agent, task, ...options }, closed), {
			minItems: 1, maxItems: RETENTION, description: "Parallel requests; set effort, model, thinking, label and timeout on each item.",
		})),
		detached: Type.Optional(Type.Boolean({ description: "Return handles immediately for wait/status/steer/stop." })),
	}, closed),
	subagent_models: Type.Object({
		provider: optional("Exact provider id filter."),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based result offset (50 per page)." })),
	}, closed),
	subagent_agents: Type.Object({ define: Type.Optional(definition), remove: optional("Runtime agent to remove.", 80) }, closed),
	subagent_status: Type.Object({ ids }, closed),
	subagent_wait: Type.Object({ ids, mode: Type.Optional(Type.String({ enum: ["any", "all"] })), timeoutMs }, closed),
	subagent_steer: Type.Object({ id: Type.String({ minLength: 1, maxLength: 80 }), message: Type.String({ minLength: 1, maxLength: 100_000 }) }, closed),
	subagent_stop: Type.Object({ ids, reason: optional("Short reason shown in the stopped run error.", 500) }, closed),
};
