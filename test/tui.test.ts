import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import type { SubagentEngine } from "../src/engine.ts";
import { formatRunLines, registerSubagentTui } from "../src/tui.ts";
import type { RunStatus } from "../src/types.ts";

const NOW = 100_000;
const UP = "\x1b[A", DOWN = "\x1b[B", PAGE_UP = "\x1b[5~", PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H", END = "\x1b[F", ESC = "\x1b", ENTER = "\r";

function run(id: string, patch: Partial<RunStatus> = {}): RunStatus {
	return { runId: id, agent: "scout", task: "Inspect", startedAt: NOW, status: "running", phase: "prompting", ...patch };
}

type Component = { render(width: number): readonly string[]; handleInput?(key: string): void; dispose?(): void };
type Dialog = { title: string; signal: AbortSignal; options?: string[]; answer(value?: string): void };

function harness(t: TestContext, mode = "tui") {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
	let runs: RunStatus[] = [];
	let reads = 0;
	let draws = 0;
	let widget: Component | undefined;
	let footer: string | undefined;
	let placement: string | undefined;
	let component: Component | undefined;
	let dialog: Dialog | undefined;
	let command: (args: string, ctx: unknown) => Promise<void>;
	const listeners = new Set<() => void>();
	const steers: [string, string][] = [];
	const stops: string[][] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const commands: string[] = [];
	const tui = { terminal: { rows: 19 }, requestRender: () => { draws++; } };
	const theme = { fg: (_color: string, text: string) => text };
	const openDialog = (title: string, signal: AbortSignal, options?: string[]) => new Promise<string | undefined>((resolve) => {
		const prompt: Dialog = { title, signal, options, answer(value) {
			if (dialog === prompt) dialog = undefined;
			resolve(value);
		} };
		dialog = prompt;
		signal.addEventListener("abort", () => { if (dialog === prompt) dialog = undefined; }, { once: true });
	});
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
		registerCommand: (name: string, options: { handler: typeof command }) => { commands.push(name); command = options.handler; },
	};
	const ctx = { mode, hasUI: true, ui: {
		theme,
		setStatus: (_key: string, text?: string) => { footer = text; },
		setWidget: (_key: string, factory?: (tui: unknown, theme: unknown) => Component, opts?: { placement: string }) => {
			widget = factory?.(tui, theme);
			if (opts) placement = opts.placement;
		},
		custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Component) => new Promise<void>((resolve) => {
			component = factory(tui, theme, getKeybindings(), () => {
				component?.dispose?.();
				component = undefined;
				resolve();
			});
		}),
		select: (title: string, options: string[], { signal }: { signal: AbortSignal }) => openDialog(title, signal, options),
		input: (title: string, _placeholder: string, { signal }: { signal: AbortSignal }) => openDialog(title, signal),
	} };
	const engine = {
		status: () => { reads++; return runs; },
		subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
		steer: async (id: string, text: string) => { steers.push([id, text]); },
		stop: (ids: string[]) => { stops.push(ids); return []; },
	};
	registerSubagentTui(pi as never, engine as unknown as SubagentEngine);
	const event = (name: string) => handlers.get(name)?.({}, ctx);
	event("session_start");
	t.after(() => event("session_shutdown"));
	return {
		commands, event, handlers, steers, stops, listeners,
		get footer() { return footer; }, get placement() { return placement; }, get reads() { return reads; }, get draws() { return draws; },
		get component() { return component; }, get dialog() { return dialog; },
		open: (args = "") => command?.(args, ctx),
		key: (key: string) => component?.handleInput?.(key),
		frame: (width = 80) => component?.render(width).join("\n") ?? "",
		widget: (width = 80) => widget?.render(width).join("\n") ?? "",
		stream: (id: string, output: string) => { runs = runs.map((row) => row.runId === id ? { ...row, output } : row); },
		publish: (...next: RunStatus[]) => { runs = next; for (const listener of listeners) listener(); },
	};
}

test("compact groups count independently; detailed formatting keeps every run active-first", () => {
	const finished = Array.from({ length: 24 }, (_, index) => run(`done-${index}`, { status: "completed", endedAt: NOW + index }));
	const running = Array.from({ length: 8 }, (_, index) => run(`live-${index}`));
	const queued = run("queued-id", { status: "queued", phase: "queued" });
	const widget = formatRunLines([finished[0]!, queued, ...running], NOW).join("\n");
	assert.match(widget, /8 running · 1 queued · 1 recent/);
	assert.match(widget, /1 more active/);
	assert.match(widget, /done-0/);
	assert.doesNotMatch(widget, /queued-id|more recent/);
	const all = [finished[0]!, queued, ...finished.slice(1), ...running];
	assert.match(formatRunLines(all, NOW).join("\n"), /21 more recent/);
	const detail = formatRunLines(all, NOW + 9_000, undefined, true).join("\n");
	assert.ok(detail.indexOf("live-7") < detail.indexOf("queued-id"));
	assert.ok(detail.indexOf("queued-id") < detail.indexOf("done-23"));
	for (const item of all) assert.ok(detail.includes(` ${item.runId} ·`), item.runId);
});

test("widget coalesces changes, advances active clocks and expires each terminal row without idle reads", async (t) => {
	const h = harness(t);
	const idleReads = h.reads;
	t.mock.timers.tick(20_000);
	assert.equal(h.reads, idleReads);
	const a = run("run-a", { label: "掃描", startedAt: Date.now(), currentTool: "read" });
	h.publish(run("transient"));
	h.publish(a);
	await Promise.resolve();
	assert.equal(h.reads, idleReads + 1);
	assert.equal(h.placement, "belowEditor");
	assert.equal(h.footer, "1 running");
	assert.match(h.widget(), /run-a.+tool:read/);
	const before = h.draws;
	t.mock.timers.tick(1_000);
	assert.ok(h.draws > before);
	assert.match(h.widget(), /1\.0s/);

	await h.publish({ ...a, phase: "settled", status: "failed", errorKind: "aborted", endedAt: Date.now() });
	assert.equal(h.footer, undefined);
	assert.match(h.widget(), /failed.+aborted/);
	t.mock.timers.tick(3_000);
	const b = run("run-b", { phase: "settled", status: "completed", endedAt: Date.now() });
	await h.publish({ ...a, phase: "settled", status: "failed", endedAt: Date.now() - 3_000 }, b);
	t.mock.timers.tick(4_999);
	assert.match(h.widget(), /run-a/);
	t.mock.timers.tick(1);
	assert.doesNotMatch(h.widget(), /run-a/);
	assert.match(h.widget(), /run-b/);
	t.mock.timers.tick(3_000);
	assert.equal(h.widget(), "");
	const idle = [h.reads, h.draws];
	t.mock.timers.tick(60_000);
	assert.deepEqual([h.reads, h.draws], idle);
});

test("real widget factory keeps narrow overflow markers and the clock samples silent active output", async (t) => {
	const h = harness(t);
	await h.publish(
		...Array.from({ length: 8 }, (_, i) => run(`run-${i}`)),
		run("waiting", { status: "queued", phase: "queued" }),
		run("done", { status: "completed", phase: "settled", endedAt: NOW }),
	);
	assert.match(h.widget(18), /1 more active/);
	assert.match(h.widget(18), /✓ done/);
	const open = h.open("run-0");
	h.key(ENTER);
	h.stream("run-0", "Latest preview");
	assert.doesNotMatch(h.frame(), /Latest preview/);
	t.mock.timers.tick(1_000);
	assert.match(h.frame(), /Latest preview/);
	h.key(ESC);
	h.key(ESC);
	await open;
});

test("root opens empty and refreshes; arguments only preselect, paging reaches all retained rows", async (t) => {
	const h = harness(t);
	assert.deepEqual(h.commands, ["subagent-status"]);
	const empty = h.open("missing-id");
	assert.match(h.frame(), /Subagent runs · 0\nNo subagent runs retained/);
	h.key(ENTER);
	const rows = Array.from({ length: 32 }, (_, i) => run(`r-${String(i).padStart(2, "0")}`, { status: "completed", endedAt: NOW - i * 1_000 }));
	const before = h.draws;
	await h.publish(...rows);
	assert.ok(h.draws > before);
	assert.match(h.frame(), /› ✓ r-00/);
	h.key(PAGE_DOWN);
	assert.match(h.frame(), /› ✓ r-11/);
	h.key(UP);
	assert.match(h.frame(), /› ✓ r-10/);
	h.key(END);
	assert.match(h.frame(), /› ✓ r-31/);
	h.key(ENTER);
	assert.match(h.frame(), /^r-31 · scout/);
	h.key(ESC);
	assert.match(h.frame(), /› ✓ r-31/);
	h.key(ESC);
	await empty;
	assert.equal(h.component, undefined);
	const selected = h.open("r-23");
	assert.match(h.frame(), /^Subagent runs · 24\/32/);
	assert.match(h.frame(), /› ✓ r-23/);
	h.key(HOME);
	assert.match(h.frame(), /› ✓ r-00/);
	h.key(ESC);
	await selected;
	assert.deepEqual([h.stops, h.steers], [[], []]);
});

test("focus stays on a run ID when it rolls over; narrow detail scrolls all retained text safely", async (t) => {
	const h = harness(t);
	const noisy = "\x1b]0;FAKE-TITLE\x07\x1b[31m猫\x1b[0m\x1b_pi:c\x07";
	const target = run("run-a", { label: noisy, task: `${noisy}\r\n次の行`, currentTool: "read" });
	await h.publish(target, run("run-b"));
	const open = h.open("run-a");
	h.key(ENTER);
	await h.publish(run("run-b"), { ...target, status: "completed", phase: "settled", endedAt: NOW, currentTool: undefined,
		output: "検査報告".repeat(120) + "\nTAIL", outputTruncated: true, usage: { input: 123, output: 45, cacheRead: 6, cacheWrite: 7, cost: 0.024 },
	});
	assert.match(h.frame(), /^run-a · 猫/);
	assert.match(h.frame(), /123 in · 45 out/);
	assert.doesNotMatch(h.frame(), /FAKE-TITLE|\x1b|\x07/);
	assert.equal(visibleWidth("猫"), 2);
	for (const width of [1, 11, 21]) {
		for (const line of (h.frame(width) + "\n" + h.widget(width)).split("\n")) assert.ok(visibleWidth(line) <= width, line);
	}
	h.frame(21);
	h.key(END);
	assert.match(h.frame(21), /TAIL/);
	h.key(PAGE_UP);
	assert.doesNotMatch(h.frame(21), /TAIL/);
	h.key(HOME);
	assert.match(h.frame(), /次の行/);
	h.key(ESC);
	assert.match(h.frame(), /› ✓ run-a/);
	h.key(ESC);
	await open;
});

test("steer and stop are scoped; dismissing either dialog or a stale target has no effect", async (t) => {
	const h = harness(t);
	const a = run("run-a");
	await h.publish(a, run("run-b"));
	const open = h.open();
	h.key(DOWN);
	h.key(ENTER);
	assert.match(h.frame(), /s Steer · x Stop/);
	h.key("s");
	assert.equal(h.dialog?.title, "Steer run-b");
	h.dialog?.answer(); // Esc in Pi's input
	await Promise.resolve();
	assert.deepEqual(h.steers, []);
	h.key("s");
	h.dialog?.answer("  ");
	await Promise.resolve();
	assert.deepEqual(h.steers, []);
	h.key("s");
	h.dialog?.answer("  Inspect tests next. ");
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(h.steers, [["run-b", "Inspect tests next."]]);
	assert.match(h.frame(), /Steering sent/);

	h.key("x");
	assert.match(h.dialog?.title ?? "", /Stop run-b\?\nOnly this run/);
	assert.deepEqual(h.dialog?.options, ["Cancel", "Stop this run"]);
	h.dialog?.answer(); // Esc in Pi's selector
	await Promise.resolve();
	assert.deepEqual(h.stops, []);
	assert.match(h.frame(), /^run-b · scout/);
	h.key("x");
	h.dialog?.answer("Cancel");
	await Promise.resolve();
	assert.deepEqual(h.stops, []);
	h.key("x");
	h.dialog?.answer("Stop this run");
	await Promise.resolve();
	assert.deepEqual(h.stops, [["run-b"]]);
	assert.match(h.frame(), /Stop requested/);

	h.key("s");
	await h.publish(a, run("run-b", { phase: "settled", status: "completed", endedAt: NOW }));
	h.dialog?.answer("Too late");
	await Promise.resolve();
	assert.equal(h.steers.length, 1);
	assert.match(h.frame(), /no longer available for steer/);
	assert.doesNotMatch(h.frame(), /s Steer|x Stop/);
	h.key(ESC);
	h.key(ESC);
	await open;
});

test("tree reset, host disposal, and shutdown release pending controls and refresh resources", async (t) => {
	const h = harness(t);
	await h.publish(run("run-a", { phase: "queued", status: "queued", queuedAt: NOW }));
	const open = h.open();
	h.frame();
	h.key(ENTER);
	assert.doesNotMatch(h.frame(), /s Steer/);
	h.key("x");
	const staleStop = h.dialog;
	assert.ok(staleStop);
	h.publish(); // engine.reset() clears old state before the UI handles session_tree
	h.event("session_tree");
	assert.equal(staleStop.signal.aborted, true);
	h.publish(run("run-new"));
	staleStop.answer("Stop this run");
	await Promise.resolve();
	assert.deepEqual(h.stops, []);
	assert.match(h.frame(), /› ● run-new/);

	h.key(ENTER);
	h.key("s");
	const staleSteer = h.dialog;
	assert.ok(staleSteer);
	h.component?.dispose?.(); // resetExtensionUI can dispose without calling done
	assert.equal(staleSteer.signal.aborted, true);
	staleSteer.answer("Too late");
	await Promise.resolve();
	assert.deepEqual(h.steers, []);
	assert.equal(h.listeners.size, 1); // only the session widget subscription remains
	void open; // Pi leaves that disposed custom() promise pending

	const reopened = h.open();
	assert.match(h.frame(), /Subagent runs/);
	h.key(ENTER);
	h.key("x");
	const stopping = h.dialog;
	assert.ok(stopping);
	h.event("session_shutdown");
	await reopened;
	assert.equal(stopping.signal.aborted, true);
	stopping.answer("Stop this run");
	await Promise.resolve();
	assert.deepEqual(h.stops, []);
	assert.equal(h.listeners.size, 0);
	assert.equal(h.widget(), "");
	assert.equal(h.footer, undefined);
	const stats = [h.draws, h.reads];
	h.publish(run("after-shutdown"));
	t.mock.timers.tick(30_000);
	assert.deepEqual([h.draws, h.reads], stats);
});

test("RPC and child sessions do not take UI resources", async (t) => {
	const rpc = harness(t, "rpc");
	await rpc.open();
	assert.deepEqual([rpc.component, rpc.reads, rpc.listeners.size], [undefined, 0, 0]);
	const previous = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		registerSubagentTui({ on: assert.fail, registerCommand: assert.fail } as never, {} as SubagentEngine);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	}
});
