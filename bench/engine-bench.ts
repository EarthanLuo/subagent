import { SubagentEngine } from "../src/engine.ts";
import { AgentRegistry, parseAgentMarkdown } from "../src/agents.ts";
import type { ChildSession, ChildSessionEvent, LaunchPlan, SessionHost } from "../src/types.ts";

/** In-process no-op host, measuring engine/orchestration overhead only (no LLM or disk). */
class NoopSession implements ChildSession {
	readonly sessionId = "noop";
	readonly messages: any[] = [];
	private listener: ((event: ChildSessionEvent) => void) | undefined;
	subscribe(listener: (event: ChildSessionEvent) => void): () => void {
		this.listener = listener;
		return () => { this.listener = undefined; };
	}
	async prompt(text: string): Promise<void> {
		const message = { role: "assistant", content: [{ type: "text", text: `done:${text}` }], stopReason: "stop", usage: { input: 1, output: 1 } };
		this.listener?.({ type: "message_end", message });
	}
	async abort(): Promise<void> {}
	async dispose(): Promise<void> {}
}

class NoopHost implements SessionHost {
	async open(_plan: LaunchPlan): Promise<ChildSession> {
		return new NoopSession();
	}
}

const agent = parseAgentMarkdown("---\nname: noop\ndescription: noop\n---\n\nnoop", "noop", "builtin");
const registry = {
	resolve: () => agent,
	list: () => [agent],
} as unknown as AgentRegistry;
const engine = new SubagentEngine({ registry, host: new NoopHost() });

async function measure(label: string, tasks: number, rounds: number): Promise<void> {
	await engine.runMany(Array.from({ length: tasks }, (_, index) => ({ agent: "noop", task: `t${index}` })), { cwd: process.cwd() });
	const started = performance.now();
	for (let round = 0; round < rounds; round++) {
		await engine.runMany(Array.from({ length: tasks }, (_, index) => ({ agent: "noop", task: `t${index}` })), { cwd: process.cwd() });
	}
	const elapsed = performance.now() - started;
	const total = tasks * rounds;
	console.log(`${label}: ${total} runs in ${elapsed.toFixed(2)}ms | ${(elapsed / total).toFixed(4)}ms/run | ${Math.round(total / (elapsed / 1000))} runs/s`);
}

await measure("single", 1, 1000);
await measure("parallel x8", 8, 250);
await measure("parallel x32", 32, 100);
