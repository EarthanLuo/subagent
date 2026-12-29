import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentProfile, ThinkingLevel } from "./types.ts";

import { asThinkingLevel } from "./plan.ts";

export interface AgentDefinitionInput {
	name: string;
	description?: string;
	systemPrompt: string;
	tools?: string[];
	excludeTools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	readOnly?: boolean;
	inheritProjectContext?: boolean;
}

function parseList(raw: string): string[] {
	const value = raw.trim();
	const source = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
	return source
		.split(/[\n,]/)
		.map((item) => item.trim().replace(/^["']|["']$/g, ""))
		.map((item) => item.replace(/^-\s+/, "").trim())
		.filter(Boolean);
}

function parseScalar(raw: string): string {
	const value = raw.trim();
	if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
		return value.slice(1, -1);
	}
	return value;
}

/** Minimal YAML frontmatter parser for flat keys and simple comma/block lists. */
export function parseAgentMarkdown(content: string, fallbackName: string, source: AgentProfile["source"], filePath?: string): AgentProfile {
	const normalized = content.replace(/\r\n/g, "\n");
	let frontmatter = "";
	let body = normalized;
	if (normalized.startsWith("---")) {
		const end = normalized.indexOf("\n---", 3);
		if (end !== -1) {
			frontmatter = normalized.slice(4, end);
			body = normalized.slice(end + 4).trim();
		}
	}

	const fields = new Map<string, string>();
	let listKey: string | undefined;
	for (const rawLine of frontmatter.split("\n")) {
		const line = rawLine.trimEnd();
		if (!line.trim()) continue;
		const listItem = line.match(/^\s+-\s+(.+)$/);
		if (listItem && listKey) {
			fields.set(listKey, `${fields.get(listKey) ?? ""}\n- ${parseScalar(listItem[1]!)}`);
			continue;
		}
		const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!match) continue;
		listKey = match[2]?.trim() ? undefined : match[1]!;
		fields.set(match[1]!, parseScalar(match[2] ?? ""));
	}

	const thinkingRaw = fields.get("thinking")?.trim();
	const thinking = asThinkingLevel(thinkingRaw);
	if (thinkingRaw && !thinking) throw new Error("Invalid agent thinking level.");
	const toolsRaw = fields.get("tools");
	const excludeRaw = fields.get("excludeTools");
	const tools = toolsRaw !== undefined ? parseList(toolsRaw) : undefined;

	return {
		name: fields.get("name")?.trim() || fallbackName,
		description: fields.get("description")?.trim() || "",
		systemPrompt: body.trim() || fields.get("systemPrompt")?.trim() || "",
		...(tools ? { tools } : {}),
		...(excludeRaw ? { excludeTools: parseList(excludeRaw) } : {}),
		...(fields.get("model") ? { model: fields.get("model") } : {}),
		...(thinking ? { thinking } : {}),
		...(fields.get("readOnly") === "true" || fields.get("acceptanceRole") === "read-only" ? { readOnly: true } : {}),
		inheritProjectContext: fields.get("inheritProjectContext") === "true",
		source,
		...(filePath ? { filePath } : {}),
	};
}

/** Build a validated profile from a runtime/inline definition. */
export function profileFromDefinition(input: AgentDefinitionInput, source: "runtime" | "inline"): AgentProfile {
	const name = input.name?.trim();
	if (!name) throw new Error("subagent: agent definition requires a non-empty name.");
	const systemPrompt = input.systemPrompt?.trim();
	if (!systemPrompt) throw new Error(`subagent: agent '${name}' requires a non-empty systemPrompt.`);
	if (name.length > 80 || systemPrompt.length > 100_000) throw new Error("subagent: agent name or system prompt exceeds the size limit.");
	if (input.thinking !== undefined && !asThinkingLevel(input.thinking)) {
		throw new Error(`subagent: invalid thinking level '${String(input.thinking)}'.`);
	}
	const tools = input.tools?.map((tool) => tool.trim()).filter(Boolean);
	const excludeTools = input.excludeTools?.map((tool) => tool.trim()).filter(Boolean);
	return {
		name,
		description: input.description?.trim() ?? "",
		systemPrompt,
		...(tools ? { tools } : {}),
		...(excludeTools?.length ? { excludeTools } : {}),
		...(input.model?.trim() ? { model: input.model.trim() } : {}),
		...(input.thinking ? { thinking: input.thinking } : {}),
		...(input.readOnly === true ? { readOnly: true } : {}),
		inheritProjectContext: input.inheritProjectContext === true,
		source,
	};
}

function readAgentDir(dir: string, source: AgentProfile["source"], into: Map<string, AgentProfile>): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const filePath = path.join(dir, entry.name);
		try {
			const profile = parseAgentMarkdown(fs.readFileSync(filePath, "utf8"), entry.name.slice(0, -3), source, filePath);
			into.set(profile.name, profile);
		} catch {
			// A malformed agent file must not prevent the other agents from loading.
		}
	}
}

export interface AgentRegistryOptions {
	agentDir?: string;
}

/** Discovers user/project markdown agents and runtime-defined agents; no bundled defaults. */
export class AgentRegistry {
	private readonly defined = new Map<string, AgentProfile>();
	private readonly user: Map<string, AgentProfile> = new Map();
	private readonly projectCache = new Map<string, Map<string, AgentProfile>>();
	private readonly agentDir: string;

	constructor(options: AgentRegistryOptions = {}) {
		this.agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
		readAgentDir(path.join(this.agentDir, "agents"), "user", this.user);
	}

	private projectAgents(cwd: string): Map<string, AgentProfile> {
		const cached = this.projectCache.get(cwd);
		if (cached) return cached;
		const agents = new Map<string, AgentProfile>();
		readAgentDir(path.join(cwd, ".pi", "agents"), "project", agents);
		readAgentDir(path.join(cwd, ".agents"), "project", agents);
		this.projectCache.set(cwd, agents);
		return agents;
	}

	define(profile: AgentProfile): void {
		this.defined.set(profile.name, profile);
	}

	remove(name: string): boolean {
		return this.defined.delete(name.trim());
	}

	reset(): void {
		this.defined.clear();
		this.projectCache.clear();
	}

	resolve(name: string, cwd: string, projectTrusted = true): AgentProfile {
		const key = name.trim();
		const profile = this.defined.get(key) ?? (projectTrusted ? this.projectAgents(cwd).get(key) : undefined) ?? this.user.get(key);
		if (profile) return profile;
		const available = this.list(cwd, projectTrusted).map((agent) => agent.name);
		throw new Error(`Unknown agent '${key}'. Available agents: ${available.join(", ") || "(none)"}. Use subagent_agents({ define }) to define one.`);
	}

	list(cwd: string, projectTrusted = true): AgentProfile[] {
		const merged = new Map<string, AgentProfile>([...this.user, ...(projectTrusted ? this.projectAgents(cwd) : []), ...this.defined]);
		return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
	}
}
