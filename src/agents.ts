import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProfile, ThinkingLevel } from "./types.ts";

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
	const thinking = thinkingRaw && THINKING_LEVELS.has(thinkingRaw as ThinkingLevel) ? thinkingRaw as ThinkingLevel : undefined;
	const toolsRaw = fields.get("tools");
	const excludeRaw = fields.get("excludeTools");
	const tools = toolsRaw ? parseList(toolsRaw) : undefined;

	return {
		name: fields.get("name")?.trim() || fallbackName,
		description: fields.get("description")?.trim() || "",
		systemPrompt: body.trim() || fields.get("systemPrompt")?.trim() || "",
		...(tools?.length ? { tools } : {}),
		...(excludeRaw ? { excludeTools: parseList(excludeRaw) } : {}),
		...(fields.get("model") ? { model: fields.get("model") } : {}),
		...(thinking ? { thinking } : {}),
		...(fields.get("readOnly") === "true" || fields.get("acceptanceRole") === "read-only" ? { readOnly: true } : {}),
		inheritProjectContext: fields.get("inheritProjectContext") === "true",
		source,
		...(filePath ? { filePath } : {}),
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
	builtinDir?: string;
	agentDir?: string;
}

/** Discovers builtin, user and project agents once per cwd; no watchers and no background rescans. */
export class AgentRegistry {
	private readonly builtin: Map<string, AgentProfile> = new Map();
	private readonly user: Map<string, AgentProfile> = new Map();
	private readonly projectCache = new Map<string, Map<string, AgentProfile>>();
	private readonly agentDir: string;

	constructor(options: AgentRegistryOptions = {}) {
		this.agentDir = options.agentDir ?? path.join(os.homedir(), ".pi", "agent");
		readAgentDir(options.builtinDir ?? path.join(PACKAGE_ROOT, "agents"), "builtin", this.builtin);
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

	resolve(name: string, cwd: string): AgentProfile {
		const key = name.trim();
		const profile = this.projectAgents(cwd).get(key) ?? this.user.get(key) ?? this.builtin.get(key);
		if (profile) return profile;
		const available = [...new Set([...this.projectAgents(cwd).keys(), ...this.user.keys(), ...this.builtin.keys()])].sort();
		throw new Error(`Unknown agent '${key}'. Available agents: ${available.join(", ") || "(none)"}.`);
	}

	list(cwd: string): AgentProfile[] {
		const merged = new Map<string, AgentProfile>([...this.builtin, ...this.user, ...this.projectAgents(cwd)]);
		return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
	}
}
