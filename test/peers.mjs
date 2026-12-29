// Pi supplies these modules at load time. Unit tests can also use an installed Pi.
import { mkdirSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fixtures = resolve("node_modules/.fixtures");
mkdirSync(fixtures, { recursive: true });
for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = fixtures;
process.env.PI_CODING_AGENT_DIR = resolve(fixtures, "test-agent-dir");
const modules = process.env.PI_MODULES;
const host = modules && createRequire(resolve(modules, "../package.json"));
registerHooks({
	resolve(name, context, next) {
		if (name !== "typebox" && name !== "@earendil-works/pi-tui") return next(name, context);
		const url = host ? pathToFileURL(host.resolve(name)) : new URL("./peers-stub.ts", import.meta.url);
		return next(url.href, context);
	},
});
