import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const marker = "[pi-output ";
const progress = /^(?:PASS|\[INFO\]|INFO) /;
const sensitive = /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:authorization|cookie|password|passwd|[\w-]{0,128}(?:secret|token|api[_-]?key))\b|\b(?:gh[pousr]_|sk-|AKIA|glpat-)[\w-]{12,}|\bbearer\s+\S+|:\/\/[^/\s]+@/i;

function save(original: string, cwd = process.cwd()): string | undefined {
	if (!process.getuid) return;
	const workspace = createHash("sha256").update(cwd).digest("hex").slice(0, 24);
	const dir = join(tmpdir(), "pi-output-" + process.getuid() + "-" + workspace);
	if (/[;\r\n]/.test(dir)) return;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) return;
	const retained: { file: string; time: number }[] = [];
	for (const name of readdirSync(dir)) {
		if (!/^[a-f0-9-]{36}\.txt$/.test(name)) continue;
		const file = join(dir, name);
		const time = lstatSync(file).mtimeMs;
		if (Date.now() - time > 86_400_000) unlinkSync(file);
		else retained.push({ file, time });
	}
	retained.sort((a, b) => b.time - a.time);
	for (const { file } of retained.slice(127)) unlinkSync(file);
	const path = join(dir, randomUUID() + ".txt");
	writeFileSync(path, original, { flag: "wx", mode: 0o600 });
	if (readFileSync(path, "utf8") !== original) {
		unlinkSync(path);
		return;
	}
	return path;
}

export function reduceText(original: string, limit: number, spill: (text: string) => string | undefined = save): string | undefined {
	if (original.length <= limit || original.length > 1024 * 1024 || Buffer.byteLength(original) > 1024 * 1024) return;
	if (!original.isWellFormed() || original.includes(marker) || original.includes("\0")) return;
	const clean = stripVTControlCharacters(original);
	if (sensitive.test(clean) || /\b(?:truncated|omitted|more lines|showing lines|continue with)\b|\[Full output:|==> text |<console_output>/i.test(clean)) return;
	const payload = clean.replace(/^Script completed\r?\nWall time [^\n]*\nOutput:\s*/, "");
	if (!progress.test(payload) && !payload.startsWith("FAIL ")) return;
	if (/^(?: *(?:[<{"]|\[(?!INFO\]))|TAP version |diff --git |@@ |---$)|\t/m.test(payload)) return;

	const lines = original.split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	const result: string[] = [];
	let length = 0;
	for (let i = 0; i < lines.length;) {
		const first = i++;
		const line = stripVTControlCharacters(lines[first]);
		if (progress.test(line)) {
			while (i < lines.length && lines[i] === lines[first]) i++;
		}
		const range = i === first + 1 ? String(i) : (first + 1) + "-" + i;
		const entry = range + ": " + line;
		length += entry.length + 1;
		if (length + 160 >= limit) return;
		result.push(entry);
	}
	if (result.length === lines.length) return;
	const path = spill(original);
	if (!path) return;
	const header = marker + result.length + "/" + lines.length + " lines; ranges repeat; original: " + path +
		"; read with offset/limit within 24h (may evict sooner); bypass: # pi-raw or // pi-raw]\n";
	if (header.length + length <= limit) return header + result.join("\n");
}

export default function output(pi: ExtensionAPI) {
	let raw = false;
	pi.on("before_agent_start", ({ prompt }) => { raw = /\bpi-raw\b/i.test(prompt); });
	pi.on("tool_result", (event, ctx) => {
		if (event.isError || ("parentToolCallId" in event && event.parentToolCallId) || raw || process.env.PI_OUTPUT_RAW === "1") return;
		if (event.toolName !== "bash" && event.toolName !== "codemode") return;
		const details = event.details as {
			truncation?: { truncated?: boolean };
			fullOutputPath?: string;
			calls?: { name: string; status: string }[];
		} | undefined;
		if (details?.truncation?.truncated || details?.fullOutputPath) return;
		const input = event.input as Record<string, unknown>;
		if (input.limit !== undefined || input.offset !== undefined) return;
		const blocks = event.content;
		const structuredContent = "structuredContent" in event ? event.structuredContent : undefined;
		let prefix = "";
		if (event.toolName === "bash") {
			const command = String(input.command);
			if (!command.endsWith(" # pi-summary") || command.includes("pi-raw") || blocks.length !== 1) return;
			const data = structuredContent as Record<string, unknown> | undefined;
			if (data !== undefined && (!data || data.truncated !== false || data.exit_code !== 0 || blocks[0].type !== "text" || data.output !== blocks[0].text ||
				Object.keys(data).some(key => !["output", "truncated", "exit_code", "wall_time_seconds"].includes(key)))) return;
		} else {
			const code = String(input.code);
			if (!code.startsWith("// pi-summary\n") || code.includes("pi-raw") || /^\s*\/\/\s*@options:/m.test(code) || structuredContent !== undefined) return;
			const calls = details?.calls;
			if (calls?.length !== 1 || calls[0]?.name !== "bash" || calls[0].status !== "ok" || blocks.length !== 2 || blocks[0].type !== "text" ||
				!/^Script completed\nWall time [^\n]+\nOutput:\n$/.test(blocks[0].text)) return;
			prefix = blocks[0].text + "\n";
		}
		const body = blocks.at(-1);
		if (body?.type !== "text" || body.text.length <= 4000) return;
		try {
			const original = prefix + body.text;
			const text = reduceText(original, 4000, value => save(value, ctx.cwd));
			if (text) return { content: [{ type: "text" as const, text }], structuredContent };
		} catch {
			// If private storage fails, keep Pi's result.
		}
	});
}
