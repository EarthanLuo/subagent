// Minimal peers for the Node-only tests. Real schema validation and rendering run in Pi.
import { stripVTControlCharacters } from "node:util";
const schema = (type: string) => (options = {}) => ({ type, ...options });
export const Type = {
	Object: (properties: unknown, options = {}) => ({ type: "object", properties, ...options }),
	String: schema("string"), Boolean: schema("boolean"), Integer: schema("integer"),
	Array: (items: unknown, options = {}) => ({ type: "array", items, ...options }),
	Union: (anyOf: unknown) => ({ anyOf }), Optional: (value: unknown) => value,
};
const keys: Record<string, string> = {
	up: "\x1b[A", down: "\x1b[B", confirm: "\r", cancel: "\x1b", pageUp: "\x1b[5~", pageDown: "\x1b[6~",
	home: "\x1b[H", end: "\x1b[F", enter: "\r", escape: "\x1b",
};
export const Key = keys;
export const matchesKey = (input: string, key: string) => input === (keys[key] ?? key);
export const getKeybindings = () => ({
	matches: (input: string, id: string) => input === keys[id.split(".").at(-1)!],
	getKeys: (id: string) => [id.split(".").at(-1)],
});
export const stripTerminalSequences = (text: string) => stripVTControlCharacters(text.replace(/\x1b[\x5f^P][\s\S]*?(?:\x07|\x1b\\)/g, ""));
export const replaceControlCharacters = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
const columns = (char: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u.test(char) ? 2 : 1;
export const visibleWidth = (text: string) => [...stripTerminalSequences(text)].reduce((width, char) => width + columns(char), 0);
export function truncateToWidth(text: string, width: number, ellipsis = "..."): string {
	if (visibleWidth(text) <= width) return text;
	const suffix = visibleWidth(ellipsis) > width ? truncateToWidth(ellipsis, width, "") : ellipsis;
	let remaining = width - visibleWidth(suffix);
	let result = "";
	for (const char of text) {
		remaining -= columns(char);
		if (remaining < 0) break;
		result += char;
	}
	return result + suffix;
}
export const wrapTextWithAnsi = (text: string, width: number) => text.split("\n").flatMap((line) => {
	const lines: string[] = [];
	let row = "";
	let used = 0;
	for (const char of line) {
		const size = columns(char);
		if (row && used + size > width) { lines.push(row); row = ""; used = 0; }
		row += char;
		used += size;
	}
	lines.push(row);
	return lines;
});
