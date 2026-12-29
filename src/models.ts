import { asThinkingLevel } from "./plan.ts";
import type { ThinkingLevel } from "./types.ts";

/** Minimal structural model shape from the child Pi ModelRuntime; never exposed raw. */
export interface AvailableModelLike {
	provider: string;
	id: string;
	api?: string;
	type?: string;
	contextWindow?: number;
	cost?: { input?: number; output?: number } | null;
}

export interface ModelRuntimeLike {
	getAvailable(provider?: string, options?: { signal?: AbortSignal }): Promise<readonly AvailableModelLike[]>;
	getModels?(): readonly AvailableModelLike[];
	getModel?(provider: string, id: string): AvailableModelLike | undefined;
	dispose?(): Promise<void> | void;
}

export function modelRefOf(model: AvailableModelLike): string {
	return `${model.provider}/${model.id}`;
}

export function isAllowedModel(model: AvailableModelLike, allowed?: readonly string[]): boolean {
	return !allowed?.length || allowed.some((entry) => entry.endsWith("/*")
		? entry === `${model.provider}/*`
		: entry === modelRefOf(model));
}

/** Pi virtual selections can route requests (including retries) to another provider. */
export function isDirectChatModel(model: AvailableModelLike): boolean {
	return model.api !== "pi-virtual" && (model.type === undefined || model.type === "chat");
}

/** Diagnostics authored at the model boundary, safe to relay without the SDK exception. */
export class ModelDiscoveryError extends Error {}

export async function readAvailableModels(runtime: ModelRuntimeLike, provider?: string, signal?: AbortSignal): Promise<readonly AvailableModelLike[]> {
	const ensureActive = () => { if (signal?.aborted) throw new ModelDiscoveryError("Child model discovery was aborted."); };
	ensureActive();
	const available = await runtime.getAvailable(provider, signal ? { signal } : undefined);
	ensureActive();
	return available.filter(isDirectChatModel);
}

export type SupportedThinkingLevels = (model: AvailableModelLike) => readonly string[];

export interface ModelListOptions {
	provider?: string;
	signal?: AbortSignal;
	allowedModels?: readonly string[];
	offset?: number;
}

export interface AvailableModelEntry {
	provider: string;
	id: string;
	thinkingLevels: string[];
	contextWindow: number | null;
	inputPerMillion: number | null;
	outputPerMillion: number | null;
}

export interface ModelListPage {
	models: AvailableModelEntry[];
	total: number;
	offset: number;
	limit: number;
	hasMore: boolean;
	nextOffset?: number;
}

export const MODEL_PAGE_SIZE = 50;

export const MODEL_LIST_NOTE =
	"Configured credentials only; not proof of permission or quota. Real access is checked on the first request. No model-list cache; no model request is made.";

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Read current candidates from the shared child runtime; no model-list cache is kept here. */
export async function listAvailableModels(
	runtime: ModelRuntimeLike,
	supportedThinkingLevels: SupportedThinkingLevels,
	options: ModelListOptions = {},
): Promise<ModelListPage> {
	const provider = options.provider;
	const offset = options.offset ?? 0;
	if (!Number.isInteger(offset) || offset < 0) throw new Error("subagent_models: offset must be a non-negative integer.");
	let available: readonly AvailableModelLike[];
	try {
		available = await readAvailableModels(runtime, provider, options.signal);
	} catch {
		if (options.signal?.aborted) throw new Error("subagent_models: aborted.");
		throw new Error("subagent_models: failed to inspect available child models; check Pi provider authentication and retry. Credential details are not included.");
	}
	const entries: AvailableModelEntry[] = [];
	for (const model of available) {
		if (provider !== undefined && model.provider !== provider) continue;
		if (!isAllowedModel(model, options.allowedModels)) continue;
		const ref = modelRefOf(model);
		let levels: string[];
		try {
			levels = supportedThinkingLevels(model).filter((level) => asThinkingLevel(level) !== undefined);
		} catch {
			throw new Error(`subagent_models: failed to read supported thinking levels for '${ref}'.`);
		}
		entries.push({
			provider: model.provider,
			id: model.id,
			thinkingLevels: levels,
			contextWindow: finiteNumber(model.contextWindow),
			inputPerMillion: finiteNumber(model.cost?.input),
			outputPerMillion: finiteNumber(model.cost?.output),
		});
	}
	entries.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
	const page = entries.slice(offset, offset + MODEL_PAGE_SIZE);
	const nextOffset = offset + page.length;
	const hasMore = nextOffset < entries.length;
	return {
		models: page,
		total: entries.length,
		offset,
		limit: MODEL_PAGE_SIZE,
		hasMore,
		...(hasMore ? { nextOffset } : {}),
	};
}

export async function loadPiAiThinkingLevels(): Promise<SupportedThinkingLevels> {
	const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
	if (typeof getSupportedThinkingLevels !== "function") {
		throw new Error("subagent: Pi getSupportedThinkingLevels is unavailable.");
	}
	return (model) => getSupportedThinkingLevels(model as unknown as Parameters<typeof getSupportedThinkingLevels>[0]);
}

/** Strict effort verification against the same getAvailable() source used to list models. */
export async function resolveExactEffortModel(
	runtime: ModelRuntimeLike,
	modelRef: string | undefined,
	thinking: ThinkingLevel | undefined,
	supportedThinkingLevels: SupportedThinkingLevels,
	signal?: AbortSignal,
): Promise<{ model: AvailableModelLike; thinkingLevel: ThinkingLevel }> {
	if (!modelRef || !thinking) {
		throw new ModelDiscoveryError("subagent: effort requires an explicit exact provider/id model and thinking level. Call subagent_models to list available candidates.");
	}
	let available: readonly AvailableModelLike[];
	try {
		available = await readAvailableModels(runtime, undefined, signal);
	} catch {
		if (signal?.aborted) throw new ModelDiscoveryError("subagent: launch aborted.");
		throw new ModelDiscoveryError("subagent: failed to verify available effort models in the child runtime; check Pi provider authentication and retry. Credential details are not included; call subagent_models after fixing authentication.");
	}
	const matches = available.filter((model) => modelRefOf(model) === modelRef);
	if (matches.length === 0) {
		throw new ModelDiscoveryError(`subagent: effort model '${modelRef}' is not currently available with configured credentials. Call subagent_models for an exact available provider/id; no fuzzy match or fallback is used.`);
	}
	if (matches.length > 1) {
		throw new ModelDiscoveryError(`subagent: effort model '${modelRef}' is ambiguous in the child runtime. Call subagent_models for an exact provider/id.`);
	}
	const model = matches[0]!;
	let levels: string[];
	try {
		levels = supportedThinkingLevels(model).filter((level) => asThinkingLevel(level) !== undefined);
	} catch {
		throw new ModelDiscoveryError(`subagent: failed to read supported thinking levels for '${modelRef}'. Call subagent_models and retry.`);
	}
	if (!levels.includes(thinking)) {
		throw new ModelDiscoveryError(`subagent: thinking '${thinking}' is not supported by '${modelRef}' (supported: ${levels.join(", ") || "none"}). No silent clamp or fallback is applied; call subagent_models.`);
	}
	return { model, thinkingLevel: thinking };
}

function formatPrice(value: number | null): string {
	if (value === null) return "n/a";
	return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

export function formatModelList(
	page: ModelListPage,
	options: { provider?: string } = {},
): {
	text: string;
	details: {
		provider?: string;
		total: number;
		offset: number;
		limit: number;
		returned: number;
		hasMore: boolean;
		nextOffset?: number;
	};
} {
	const scope = options.provider !== undefined ? `; provider ${options.provider}` : "";
	const summary = `total ${page.total}, offset ${page.offset}, showing ${page.models.length} (max ${page.limit})${scope}`;
	const header = `provider/id | thinking | context | $in/$out per 1M (${summary})`;
	const rows = page.models.map((entry) => {
		const thinking = entry.thinkingLevels.length > 0 ? entry.thinkingLevels.join(",") : "(none)";
		const ctx = entry.contextWindow === null ? "n/a" : String(entry.contextWindow);
		return `${entry.provider}/${entry.id} | ${thinking} | ${ctx} | $${formatPrice(entry.inputPerMillion)}/$${formatPrice(entry.outputPerMillion)}`;
	});
	const lines = [header, ...rows];
	if (page.total === 0) lines.push("No available chat models in the child runtime.");
	if (page.hasMore && page.nextOffset !== undefined) {
		const remaining = page.total - page.nextOffset;
		lines.push(`More: ${remaining} remaining; call subagent_models with offset ${page.nextOffset}${options.provider !== undefined ? ` and provider ${JSON.stringify(options.provider)}` : ""}.`);
	}
	lines.push(`Note: ${MODEL_LIST_NOTE}`);
	return {
		text: lines.join("\n"),
		details: {
			...(options.provider !== undefined ? { provider: options.provider } : {}),
			total: page.total,
			offset: page.offset,
			limit: page.limit,
			returned: page.models.length,
			hasMore: page.hasMore,
			...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
		},
	};
}
