import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSubagentTool } from "./src/tool.ts";

export default function registerSubagentEngine(pi: ExtensionAPI): void {
	// A Pi child session must not load this extension again.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	registerSubagentTool(pi);
}
