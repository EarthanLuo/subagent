import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentEngine } from "./engine.ts";
import type { RunStatus } from "./types.ts";

const WIDGET_KEY = "subagent-engine";
const STATUS_KEY = "subagent-engine";
const RECENT_VISIBLE_MS = 8_000;

interface TuiTheme {
	fg(color: string, text: string): string;
}

const PLAIN_THEME: TuiTheme = { fg: (_color, text) => text };

function oneLine(text: string, max: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const seconds = Math.floor(ms / 1000);
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function icon(status: RunStatus["status"]): string {
	return status === "running" ? "●" : status === "queued" ? "○" : status === "completed" ? "✓" : "✗";
}

function colorFor(status: RunStatus["status"]): string {
	return status === "completed" ? "success" : status === "failed" ? "error" : status === "queued" ? "dim" : "accent";
}

export function formatRunLines(
	statuses: readonly RunStatus[],
	now: number,
	theme: TuiTheme = PLAIN_THEME,
	detailed = false,
): string[] {
	if (statuses.length === 0) return [];
	const active = statuses.filter((run) => run.status === "running" || run.status === "queued");
	const terminal = statuses.filter((run) => run.status === "completed" || run.status === "failed");
	const shown = detailed ? statuses.slice(-20) : [...active.slice(0, 8), ...terminal.slice(-3)];
	const running = active.filter((run) => run.status === "running").length;
	const queued = active.filter((run) => run.status === "queued").length;
	const lines: string[] = [
		theme.fg("toolTitle", `Subagents · ${running} running${queued ? ` · ${queued} queued` : ""}${terminal.length ? ` · ${terminal.length} recent` : ""}`),
	];
	for (const run of shown) {
		const elapsed = formatDuration(run.durationMs ?? (run.status === "queued" ? 0 : Math.max(0, now - run.startedAt)));
		const name = run.label ?? run.agent;
		const parts = [`${icon(run.status)} ${run.runId} ${name}`, run.status];
		if (run.effort) parts.push(`effort:${run.effort}`);
		if (run.status === "running" && run.currentTool) parts.push(`tool:${run.currentTool}`);
		parts.push(elapsed);
		if (run.status === "completed" && run.toolCalls !== undefined) parts.push(`${run.toolCalls} tools`);
		if (run.status === "failed" && run.errorKind) parts.push(run.errorKind);
		lines.push(theme.fg(colorFor(run.status), parts.join(" · ")));
		if (run.task) lines.push(theme.fg("dim", `  task: ${oneLine(run.task, detailed ? 200 : 100)}`));
		if (run.output && (run.status === "running" || detailed)) {
			lines.push(theme.fg("dim", `  output: ${oneLine(run.output, detailed ? 300 : 100)}`));
		}
		if (detailed && (run.effort || run.model || run.thinking)) {
			const selection = [run.effort, run.model, run.thinking ? `thinking:${run.thinking}` : undefined].filter(Boolean).join(" · ");
			lines.push(theme.fg("dim", `  selection: ${selection}`));
		}
		if (run.error) {
			lines.push(theme.fg("error", `  error: ${oneLine(run.error, detailed ? 300 : 120)}`));
		}
		if (detailed && run.status !== "running" && run.status !== "queued") {
			const stats = [
				run.turns !== undefined ? `${run.turns} turns` : undefined,
				run.toolCalls !== undefined ? `${run.toolCalls} tools` : undefined,
				run.cost !== undefined ? `$${run.cost.toFixed(4)}` : undefined,
			].filter(Boolean);
			if (stats.length) lines.push(theme.fg("dim", `  usage: ${stats.join(" · ")}`));
		}
	}
	if (!detailed && active.length > shown.length) {
		lines.push(theme.fg("dim", `  … ${active.length - shown.length} more active`));
	}
	return lines;
}

export function registerSubagentTui(pi: ExtensionAPI, engine: SubagentEngine): void {
	let ctx: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let lastKey = "";
	let lastActivityAt = 0;

	const clear = (): void => {
		if (!ctx?.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		if (lastKey) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			lastKey = "";
		}
	};

	const refresh = (): void => {
		if (!ctx || !ctx.hasUI || ctx.mode !== "tui") return;
		const now = Date.now();
		const statuses = engine.status();
		const active = statuses.filter((run) => run.status === "running" || run.status === "queued");
		if (active.length > 0) lastActivityAt = now;
		const visible = active.length > 0 || (lastActivityAt > 0 && now - lastActivityAt < RECENT_VISIBLE_MS);
		if (!visible) {
			clear();
			return;
		}
		const running = active.filter((run) => run.status === "running").length;
		const queued = active.filter((run) => run.status === "queued").length;
		ctx.ui.setStatus(STATUS_KEY, `${running} running${queued ? ` · ${queued} queued` : ""}`);
		const theme = ctx.ui.theme as unknown as TuiTheme;
		const lines = formatRunLines(statuses, now, theme);
		const key = lines.join("\n");
		if (key === lastKey) return;
		lastKey = key;
		ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "belowEditor" });
	};

	pi.on("session_start", (_event, current) => {
		ctx = current;
		lastKey = "";
		lastActivityAt = 0;
		refresh();
		if (!timer) timer = setInterval(refresh, 250);
	});

	pi.on("session_shutdown", () => {
		if (timer) clearInterval(timer);
		timer = undefined;
		clear();
		ctx = undefined;
	});

	pi.on("agent_end", () => refresh());
	pi.on("tool_result", () => refresh());

	pi.registerCommand("subagent-status", {
		description: "Show retained subagent runs, current tool, output and errors",
		handler: async (args, commandCtx) => {
			if (!commandCtx.hasUI) return;
			const id = args.trim();
			let statuses: RunStatus[];
			try {
				statuses = engine.status(id ? [id] : undefined);
			} catch (error) {
				commandCtx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				return;
			}
			if (statuses.length === 0) {
				commandCtx.ui.notify("No subagent runs retained.", "info");
				return;
			}
			const text = formatRunLines(statuses, Date.now(), PLAIN_THEME, true).join("\n");
			commandCtx.ui.notify(text, statuses.some((run) => run.status === "failed") ? "warning" : "info");
		},
	});
}
