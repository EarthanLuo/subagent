import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { SubagentEngine } from "./engine.ts";
import type { RunStatus } from "./types.ts";
import { createRunPicker, formatRunLines, isActive, recentUntil } from "./view.ts";

export { formatRunLines } from "./view.ts";

const KEY = "subagent-engine";
const CLOCK_MS = 1_000;

function interactive(ctx: ExtensionContext): boolean {
	return process.env.PI_SUBAGENT_CHILD !== "1" && ctx.hasUI && ctx.mode === "tui";
}

export function registerSubagentTui(pi: ExtensionAPI, engine: SubagentEngine): void {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	let session: ExtensionContext | undefined;
	let unsubscribe: (() => void) | undefined;
	let clock: ReturnType<typeof setTimeout> | undefined;
	let runs: RunStatus[] = [];
	let visibleRuns: RunStatus[] = [];
	let footer: string | undefined;
	let widgetVisible = false;
	let redrawWidget: (() => void) | undefined;
	let picker: ReturnType<typeof createRunPicker> | undefined;
	let opening = false;

	function clearWidget(ctx: ExtensionContext): void {
		if (widgetVisible) ctx.ui.setWidget(KEY, undefined);
		widgetVisible = false;
		redrawWidget = undefined;
	}

	function paint(): void {
		if (!session) return;
		const ctx = session;
		clearTimeout(clock);
		clock = undefined;
		const now = Date.now();
		const active = runs.filter(isActive);
		const recent = runs.filter((run) => !isActive(run) && now < recentUntil(run));
		visibleRuns = [...active, ...recent];
		const running = active.filter((run) => run.status === "running").length;
		const queued = active.length - running;
		const nextFooter = active.length ? `${running} running${queued ? ` · ${queued} queued` : ""}` : undefined;
		if (nextFooter !== footer) {
			footer = nextFooter;
			ctx.ui.setStatus(KEY, footer);
		}
		if (!visibleRuns.length) clearWidget(ctx);
		else if (typeof ctx.ui.custom !== "function") {
			// Minimal adapters can display text but do not support Pi components.
			widgetVisible = true;
			ctx.ui.setWidget(KEY, formatRunLines(visibleRuns, now, ctx.ui.theme), { placement: "belowEditor" });
		} else if (!widgetVisible) {
			widgetVisible = true;
			ctx.ui.setWidget(KEY, (tui, theme) => {
				redrawWidget = () => tui.requestRender();
				return {
					render: (width) => formatRunLines(visibleRuns, Date.now(), theme).map((line) => truncateToWidth(line, width, "…")),
					invalidate() {},
				};
			}, { placement: "belowEditor" });
		} else redrawWidget?.();
		picker?.refresh();

		if (visibleRuns.length) {
			// Active runs may stream output without a change event for each token.
			// Once no runs are active, only schedule the next recent-row expiry.
			const delay = recent.reduce((min, run) => Math.min(min, recentUntil(run) - now), active.length ? CLOCK_MS : Infinity);
			clock = setTimeout(active.length ? update : paint, delay);
		}
	}

	function update(): void {
		if (!session) return;
		runs = engine.status();
		paint();
	}

	function shutdown(): void {
		const ctx = session;
		session = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
		clearTimeout(clock);
		clock = undefined;
		picker?.close();
		opening = false;
		if (ctx) {
			clearWidget(ctx);
			if (footer !== undefined) ctx.ui.setStatus(KEY, undefined);
		}
		footer = undefined;
		runs = visibleRuns = [];
	}

	pi.on("session_start", (_event, ctx) => {
		shutdown();
		if (!interactive(ctx)) return;
		session = ctx;
		let queued = false;
		let live = true;
		const remove = engine.subscribe(() => {
			if (queued) return;
			queued = true;
			queueMicrotask(() => {
				queued = false;
				if (live) update();
			});
		});
		unsubscribe = () => { live = false; remove(); };
		update();
	});
	pi.on("agent_end", () => {
		if (session && typeof session.ui.custom !== "function") update();
	});
	pi.on("session_tree", () => {
		picker?.reset();
		update();
	});
	pi.on("session_shutdown", shutdown);

	pi.registerCommand("subagent-status", {
		description: "Inspect and control retained subagent runs",
		handler: async (args, ctx) => {
			if (!interactive(ctx) || !session || opening) return;
			if (typeof ctx.ui.custom !== "function") {
				const statuses = engine.status();
				const text = formatRunLines(statuses, Date.now(), undefined, true).join("\n");
				ctx.ui.notify(text || "No subagent runs retained.", statuses.some((run) => run.status === "failed") ? "warning" : "info");
				return;
			}
			const owner = session;
			let component: typeof picker;
			opening = true;
			try {
				await ctx.ui.custom<void>((tui, theme, keys, done) => {
					component = createRunPicker(tui, theme, keys, ctx.ui, engine, () => runs, args.trim(), () => done(), () => {
						if (picker !== component) return;
						picker = undefined;
						opening = false;
					});
					if (session === owner) picker = component;
					else component.close();
					return component;
				}, { blocked: { kind: "question", message: "Subagent runs" } });
			} finally {
				if (component) component.dispose();
				else if (session === owner) opening = false;
			}
		},
	});
}
