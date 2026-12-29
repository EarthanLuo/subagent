import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type KeybindingsManager, type TUI,
} from "@earendil-works/pi-tui";
import type { SubagentEngine } from "./engine.ts";
import type { RunStatus } from "./types.ts";
import { canStop } from "./receipts.ts";

type Color = "toolTitle" | "accent" | "dim" | "muted" | "success" | "warning" | "error";
type Theme = { fg(color: Color, text: string): string };
const PLAIN_THEME: Theme = { fg: (_color, text) => text };
const RECENT_MS = 8_000;

function clean(text: string): string {
	// Strip sequences before splitting so an OSC/APC cannot straddle display lines.
	return stripTerminalSequences(text).replace(/\r\n?/g, "\n").split("\n").map(replaceControlCharacters).join("\n");
}

function inline(text: string): string {
	return clean(text).replace(/\s+/g, " ").trim();
}

export function isActive(run: RunStatus): boolean {
	return run.status === "running" || run.status === "queued";
}

function endedAt(run: RunStatus): number {
	return run.endedAt ?? run.startedAt + (run.durationMs ?? 0);
}

export function recentUntil(run: RunStatus): number {
	return endedAt(run) + RECENT_MS;
}

const rank: Record<RunStatus["status"], number> = { running: 0, queued: 1, completed: 2, failed: 2 };
const color: Record<RunStatus["status"], Color> = { running: "accent", queued: "muted", completed: "success", failed: "error" };
const glyph = { running: "●", queued: "○", completed: "✓", failed: "✗" };

function ordered(runs: readonly RunStatus[]): RunStatus[] {
	return [...runs].sort((a, b) => rank[a.status] - rank[b.status] || (!isActive(a) ? endedAt(b) - endedAt(a) : 0));
}

function duration(ms: number): string {
	ms = Math.max(0, ms);
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
	const seconds = Math.floor(ms / 1_000);
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function stateParts(run: RunStatus, now: number): string[] {
	const phase = run.phase && !["queued", "settled", "prompting"].includes(run.phase) ? `/${run.phase}` : "";
	const elapsed = run.status === "queued"
		? `${duration(run.queueMs ?? now - (run.queuedAt ?? run.startedAt))} waiting`
		: duration(run.durationMs ?? ((isActive(run) ? now : endedAt(run)) - run.startedAt));
	return [run.status + phase, elapsed, ...(run.currentTool ? [`tool:${inline(run.currentTool)}`] : []), ...(run.errorKind ? [run.errorKind] : [])];
}

function runName(run: RunStatus): string {
	return inline(run.label ?? run.agent);
}

function row(run: RunStatus, now: number): string {
	const [state, ...extra] = stateParts(run, now);
	return [`${glyph[run.status]} ${inline(run.runId)}`, state, truncateToWidth(runName(run), 24, "…"), ...extra].filter(Boolean).join(" · ");
}

function metadata(run: RunStatus): string[] {
	const parts = [
		`agent: ${inline(run.agent)}`,
		run.phase === "prompting" ? "phase: prompting" : undefined,
		run.queueMs !== undefined && run.status !== "queued" ? `queue: ${duration(run.queueMs)}` : undefined,
		run.effort ? `effort: ${run.effort}` : undefined,
		run.model ? `model: ${inline(run.model)}` : undefined,
		run.thinking ? `thinking: ${run.thinking}` : undefined,
	];
	const cost = run.usage?.cost ?? run.cost;
	const usage = [
		run.turns !== undefined ? `${run.turns} turn${run.turns === 1 ? "" : "s"}` : undefined,
		run.toolCalls !== undefined ? `${run.toolCalls} tool${run.toolCalls === 1 ? "" : "s"}` : undefined,
		...(run.usage ? [`${run.usage.input} in`, `${run.usage.output} out`, `${run.usage.cacheRead} cache read`, `${run.usage.cacheWrite} cache write`] : []),
		cost !== undefined ? `$${cost.toFixed(4)}` : undefined,
	].filter(Boolean);
	return [...parts.filter((part): part is string => part !== undefined), ...(usage.length ? [`usage: ${usage.join(" · ")}`] : [])];
}

function sections(run: RunStatus) {
	const result = [
		{ title: "Task", text: run.task, tone: "toolTitle" },
		{ title: run.outputTruncated ? "Output (truncated)" : "Output", text: run.output || (run.outputTruncated ? "No retained output." : ""), tone: "toolTitle" },
		{ title: "Error", text: run.error ?? "", tone: "error" },
	] as const;
	return result.filter(({ text }) => text);
}

export function formatRunLines(
	statuses: readonly RunStatus[], now: number, theme: Theme = PLAIN_THEME, detailed = false,
): string[] {
	const orderedRuns = ordered(statuses);
	const active = orderedRuns.filter(isActive);
	const terminal = orderedRuns.filter((run) => !isActive(run) && (detailed || now < recentUntil(run)));
	if (!active.length && !terminal.length) return [];
	const running = active.filter((run) => run.status === "running").length;
	const queued = active.length - running;
	const lines = [theme.fg("toolTitle", `Subagents · ${running} running${queued ? ` · ${queued} queued` : ""}${terminal.length ? ` · ${terminal.length} ${detailed ? "finished" : "recent"}` : ""}`)];
	for (const [group, limit, label] of [[active, 8, "active"], [terminal, 3, "recent"]] as const) {
		for (const run of detailed ? group : group.slice(0, limit)) {
			lines.push(theme.fg(color[run.status], row(run, now)));
			if (!detailed) continue;
			for (const line of metadata(run)) lines.push(theme.fg("dim", `  ${line}`));
			for (const { title, text, tone } of sections(run)) {
				lines.push(theme.fg(tone, `  ${title}:`), ...clean(text).split("\n").map((line) => `    ${line}`));
			}
		}
		if (!detailed && group.length > limit) lines.push(theme.fg("dim", `… ${group.length - limit} more ${label}`));
	}
	return lines;
}

type Picker = Component & { close(): void; reset(): void; refresh(): void; dispose(): void };
type Controls = Pick<SubagentEngine, "status" | "steer" | "stop">;
type Dialogs = Pick<ExtensionContext["ui"], "select" | "input">;

function canSteer(run: RunStatus): boolean {
	return run.status === "running" && (run.phase === undefined || run.phase === "prompting");
}

export function createRunPicker(
	tui: TUI, theme: Theme, keys: KeybindingsManager, ui: Dialogs, engine: Controls,
	getRuns: () => readonly RunStatus[], preselect: string, done: () => void, release: () => void,
): Picker {
	let selectedId: string | undefined = preselect || undefined;
	let selectedIndex = 0;
	let first = 0;
	let detailId: string | undefined;
	let scroll = 0;
	let detailLength = 0;
	let detailHeight = 1;
	let feedback = "";
	let action: AbortController | undefined;
	let closed = false;
	const wrapped = new Map<string, { source: string; width: number; lines: string[] }>();

	function refresh(): void {
		if (!closed) tui.requestRender();
	}

	function back(): void {
		action?.abort();
		action = undefined;
		detailId = undefined;
		scroll = 0;
		feedback = "";
		wrapped.clear();
	}

	function dispose(): void {
		if (closed) return;
		closed = true;
		back();
		release();
	}

	function choice(runs: readonly RunStatus[]): number {
		const current = runs.findIndex((run) => run.runId === selectedId);
		selectedIndex = current >= 0 ? current : Math.max(0, Math.min(selectedIndex, runs.length - 1));
		if (runs.length) selectedId = runs[selectedIndex]?.runId;
		return selectedIndex;
	}

	const pageHeight = () => Math.max(1, Math.min(12, tui.terminal.rows - 8));
	const clampScroll = (offset: number) => Math.max(0, Math.min(offset, detailLength - detailHeight));

	async function control(id: string, kind: "steer" | "stop"): Promise<void> {
		if (action) return;
		const controller = new AbortController();
		const { signal } = controller;
		action = controller;
		feedback = "";
		try {
			const allowed = kind === "steer" ? canSteer : canStop;
			const getTarget = () => engine.status().find((run) => run.runId === id);
			const target = getTarget();
			if (!target || !allowed(target)) throw new Error(`Run ${inline(id)} is no longer available for ${kind}.`);
			const targetId = inline(id);
			let message: string | undefined;
			if (kind === "stop") {
				const confirm = "Stop this run";
				const result = await ui.select(`Stop ${targetId}?\nOnly this run will be stopped.`, ["Cancel", confirm], { signal, blockedKind: "permission" });
				if (result !== confirm) return;
			} else {
				message = (await ui.input(`Steer ${targetId}`, "Message to this run", { signal }))?.trim();
				if (!message) return;
			}
			if (signal.aborted) return;
			const current = getTarget();
			if (!current || !allowed(current)) throw new Error(`Run ${targetId} is no longer available for ${kind}.`);
			if (message !== undefined) await engine.steer(id, message, signal);
			else engine.stop([id]);
			if (!signal.aborted) feedback = kind === "steer" ? "Steering sent." : "Stop requested.";
		} catch (error) {
			if (!signal.aborted) feedback = inline(error instanceof Error ? error.message : String(error));
		} finally {
			if (action === controller) {
				action = undefined;
				refresh();
			}
		}
	}

	return {
		capturesViewportInput: true,
		invalidate: () => wrapped.clear(),
		refresh,
		dispose,
		close() {
			if (closed) return;
			dispose();
			done();
		},
		reset() {
			back();
			selectedId = undefined;
			selectedIndex = first = 0;
			refresh();
		},
		render(width) {
			if (closed || width < 1) return [];
			const fit = (line: string) => truncateToWidth(line, width, "…");
			const hints = (wide: string, narrow: string) => theme.fg("dim", visibleWidth(wide) <= width ? wide : narrow);
			const runs = getRuns();
			const now = Date.now();
			if (detailId === undefined) {
				const rows = ordered(runs);
				const index = choice(rows);
				const height = pageHeight();
				first = Math.max(0, Math.min(Math.max(first, index - height + 1), index, rows.length - height));
				const count = rows.length ? `${index + 1}/${rows.length}` : "0";
				const lines = [theme.fg("toolTitle", `Subagent runs · ${count}`)];
				for (const run of rows.slice(first, first + height)) {
					const focused = run.runId === selectedId;
					lines.push(theme.fg(focused ? "accent" : color[run.status], `${focused ? "› " : "  "}${row(run, now)}`));
				}
				if (!rows.length) lines.push(theme.fg("muted", "No subagent runs retained."));
				lines.push(hints("↑↓ Move · PgUp/PgDn Page · Home/End Jump", "↑↓ Move · PgUp/Dn"));
				lines.push(theme.fg("dim", "Enter Details · Esc Close"));
				return lines.map(fit);
			}

			const run = runs.find((candidate) => candidate.runId === detailId);
			const title = theme.fg("toolTitle", `${inline(detailId)} · ${run ? runName(run) : "Run details"}`);
			const body: string[][] = [];
			if (run) {
				body.push(wrapTextWithAnsi(theme.fg(color[run.status], stateParts(run, now).join(" · ")), width));
				if (run.label && visibleWidth(title) > width) body.push(wrapTextWithAnsi(theme.fg("muted", `label: ${runName(run)}`), width));
				for (const line of metadata(run)) body.push(wrapTextWithAnsi(theme.fg("muted", line), width));
				for (const { title, text, tone } of sections(run)) {
					let section = wrapped.get(title);
					if (!section || section.source !== text || section.width !== width) {
						section = { source: text, width, lines: wrapTextWithAnsi(clean(text), width) };
						wrapped.set(title, section);
					}
					body.push(["", theme.fg(tone, title)], section.lines);
				}
			} else body.push([theme.fg("muted", "Run is no longer retained.")]);

			const actions = run ? [typeof ui.input === "function" && canSteer(run) && "s Steer", typeof ui.select === "function" && canStop(run) && "x Stop"].filter(Boolean).join(" · ") : "";
			detailLength = body.reduce((count, block) => count + block.length, 0);
			detailHeight = Math.max(1, Math.min(16, tui.terminal.rows - 9) - Number(Boolean(actions)) - Number(Boolean(feedback)));
			scroll = clampScroll(scroll);
			let start = 0;
			const window = body.flatMap((block) => {
				const lines = block.slice(Math.max(0, scroll - start), Math.max(0, scroll + detailHeight - start));
				start += block.length;
				return lines;
			});
			return [
				title,
				...window,
				...(feedback ? [theme.fg("warning", feedback)] : []),
				...(actions ? [theme.fg("accent", actions)] : []),
				hints(`↑↓ Scroll · PgUp/PgDn · ${scroll + 1}–${Math.min(scroll + detailHeight, detailLength)}/${detailLength}`, `↑↓ Scroll · ${scroll + 1}/${detailLength}`),
				theme.fg("dim", "Esc Back"),
			].map(fit);
		},
		handleInput(data) {
			if (closed) return;
			if (matchesKey(data, "escape") || keys.matches(data, "tui.select.cancel")) {
				if (detailId === undefined) this.close();
				else { back(); refresh(); }
				return;
			}
			const up = keys.matches(data, "tui.select.up");
			const down = keys.matches(data, "tui.select.down");
			const pageUp = keys.matches(data, "tui.select.pageUp");
			const pageDown = keys.matches(data, "tui.select.pageDown");
			const home = matchesKey(data, "home");
			const end = matchesKey(data, "end");
			if (detailId !== undefined) {
				const run = getRuns().find((candidate) => candidate.runId === detailId);
				if (run && matchesKey(data, "s") && typeof ui.input === "function" && canSteer(run)) void control(detailId, "steer");
				else if (run && matchesKey(data, "x") && typeof ui.select === "function" && canStop(run)) void control(detailId, "stop");
				else if (up || down || pageUp || pageDown || home || end) {
					scroll = clampScroll(home ? 0 : end ? detailLength : scroll + (up ? -1 : down ? 1 : pageUp ? -detailHeight : detailHeight));
				} else return;
			} else {
				const runs = ordered(getRuns());
				if (!runs.length) return;
				const index = choice(runs);
				if (matchesKey(data, "enter") || keys.matches(data, "tui.select.confirm")) detailId = selectedId;
				else if (up || down || pageUp || pageDown || home || end) {
					const next = home ? 0 : end ? runs.length - 1 : index + (up ? -1 : down ? 1 : pageUp ? -pageHeight() : pageHeight());
					selectedIndex = Math.max(0, Math.min(next, runs.length - 1));
					selectedId = runs[selectedIndex]?.runId;
				} else return;
			}
			refresh();
		},
	};
}
