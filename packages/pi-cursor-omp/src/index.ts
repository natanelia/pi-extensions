import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Api,
	type Context,
	type Model,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
type JsonObject = { [key: string]: JsonValue };

type StreamState = {
	partial: AssistantMessage;
	mappedContent: Map<number, number>;
	finalMessage?: JsonObject;
	stderr: string;
	settled: boolean;
};

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
	if (Array.isArray(value)) return value.every(isJsonValue);
	if (typeof value !== "object") return false;
	return Object.values(value).every(isJsonValue);
}

function parseJson(line: string): JsonValue | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return isJsonValue(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function objectValue(value: JsonValue | undefined, key: string): JsonObject | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const nested = value[key];
	return typeof nested === "object" && nested !== null && !Array.isArray(nested) ? nested : undefined;
}

function stringValue(value: JsonValue | undefined, key: string): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const nested = value[key];
	return typeof nested === "string" ? nested : undefined;
}

function numberValue(value: JsonValue | undefined, key: string): number | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const nested = value[key];
	return typeof nested === "number" ? nested : undefined;
}

function textFromContent(content: JsonValue | undefined): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (typeof block !== "object" || block === null || Array.isArray(block)) return "";
			const type = typeof block.type === "string" ? block.type : "";
			if (type === "text") return typeof block.text === "string" ? block.text : "";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function piMessageText(message: Context["messages"][number]): string {
	if (message.role === "user") return typeof message.content === "string" ? message.content : message.content.map((block) => block.type === "text" ? block.text : `[image:${block.mimeType}]`).join("\n");
	if (message.role === "assistant") return message.content.map((block) => {
		if (block.type === "text") return block.text;
		if (block.type === "thinking") return `[thinking]\n${block.thinking}`;
		return `[tool ${block.name}] ${JSON.stringify(block.arguments)}`;
	}).join("\n");
	return message.content.map((block) => block.type === "text" ? block.text : `[image:${block.mimeType}]`).join("\n");
}

function buildPrompt(context: Context): string {
	const messages = [...context.messages];
	const current = messages.at(-1)?.role === "user" ? messages.pop() : undefined;
	const history = messages.map((message) => `[${message.role}]\n${piMessageText(message)}`).join("\n\n");
	const currentText = current ? piMessageText(current) : "Continue the task using the workspace tools.";
	return [
		history ? `Previous Pi conversation:\n${history}` : "",
		"Current user request:",
		currentText,
	].filter(Boolean).join("\n\n");
}

function modelMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function pushTextDelta(state: StreamState, stream: AssistantMessageEventStream, sourceIndex: number, delta: string): void {
	let contentIndex = state.mappedContent.get(sourceIndex);
	if (contentIndex === undefined || state.partial.content[contentIndex]?.type !== "text") {
		contentIndex = state.partial.content.length;
		state.mappedContent.set(sourceIndex, contentIndex);
		state.partial.content.push({ type: "text", text: "" });
		stream.push({ type: "text_start", contentIndex, partial: { ...state.partial, content: [...state.partial.content] } });
	}
	const block = state.partial.content[contentIndex];
	if (block.type !== "text") return;
	block.text += delta;
	stream.push({ type: "text_delta", contentIndex, delta, partial: { ...state.partial, content: [...state.partial.content] } });
}

function pushThinkingDelta(state: StreamState, stream: AssistantMessageEventStream, sourceIndex: number, delta: string): void {
	let contentIndex = state.mappedContent.get(sourceIndex);
	if (contentIndex === undefined || state.partial.content[contentIndex]?.type !== "thinking") {
		contentIndex = state.partial.content.length;
		state.mappedContent.set(sourceIndex, contentIndex);
		state.partial.content.push({ type: "thinking", thinking: "" });
		stream.push({ type: "thinking_start", contentIndex, partial: { ...state.partial, content: [...state.partial.content] } });
	}
	const block = state.partial.content[contentIndex];
	if (block.type !== "thinking") return;
	block.thinking += delta;
	stream.push({ type: "thinking_delta", contentIndex, delta, partial: { ...state.partial, content: [...state.partial.content] } });
}

function consumeAssistantEvent(state: StreamState, stream: AssistantMessageEventStream, event: JsonObject): void {
	const type = typeof event.type === "string" ? event.type : "";
	const sourceIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
	const delta = typeof event.delta === "string" ? event.delta : "";
	if (type === "text_delta" && delta) pushTextDelta(state, stream, sourceIndex, delta);
	if (type === "thinking_delta" && delta) pushThinkingDelta(state, stream, sourceIndex, delta);
	if (type === "text_end" && typeof event.content === "string") {
		const contentIndex = state.mappedContent.get(sourceIndex);
		if (contentIndex !== undefined) stream.push({ type: "text_end", contentIndex, content: event.content, partial: { ...state.partial, content: [...state.partial.content] } });
	}
	if (type === "thinking_end" && typeof event.content === "string") {
		const contentIndex = state.mappedContent.get(sourceIndex);
		if (contentIndex !== undefined) stream.push({ type: "thinking_end", contentIndex, content: event.content, partial: { ...state.partial, content: [...state.partial.content] } });
	}
}

function usageFromMessage(message: JsonObject | undefined): Usage {
	const usage = objectValue(message, "usage");
	const input = numberValue(usage, "input") ?? 0;
	const output = numberValue(usage, "output") ?? 0;
	const cacheRead = numberValue(usage, "cacheRead") ?? 0;
	const cacheWrite = numberValue(usage, "cacheWrite") ?? 0;
	const totalTokens = numberValue(usage, "totalTokens") ?? input + output + cacheRead + cacheWrite;
	const cost = objectValue(usage, "cost");
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: {
			input: numberValue(cost, "input") ?? 0,
			output: numberValue(cost, "output") ?? 0,
			cacheRead: numberValue(cost, "cacheRead") ?? 0,
			cacheWrite: numberValue(cost, "cacheWrite") ?? 0,
			total: numberValue(cost, "total") ?? 0,
		},
	};
}

function finishReason(message: JsonObject | undefined): "stop" | "length" | "toolUse" {
	const reason = stringValue(message, "stopReason");
	if (reason === "length") return "length";
	if (reason === "toolUse") return "toolUse";
	return "stop";
}

function addFinalText(state: StreamState, stream: AssistantMessageEventStream): void {
	const finalText = textFromContent(state.finalMessage?.content);
	if (!finalText || state.partial.content.some((block) => block.type === "text" && block.text.includes(finalText))) return;
	const contentIndex = state.partial.content.length;
	state.partial.content.push({ type: "text", text: finalText });
	stream.push({ type: "text_start", contentIndex, partial: { ...state.partial, content: [...state.partial.content] } });
	stream.push({ type: "text_delta", contentIndex, delta: finalText, partial: { ...state.partial, content: [...state.partial.content] } });
	stream.push({ type: "text_end", contentIndex, content: finalText, partial: { ...state.partial, content: [...state.partial.content] } });
}

function base64Url(bytes: Uint8Array): string {
	let value = "";
	for (const byte of bytes) value += String.fromCharCode(byte);
	return Buffer.from(value, "binary").toString("base64url");
}

async function cursorLogin(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const verifierBytes = new Uint8Array(32);
	crypto.getRandomValues(verifierBytes);
	const verifier = base64Url(verifierBytes);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = base64Url(new Uint8Array(digest));
	const uuid = crypto.randomUUID();
	const params = new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" });
	callbacks.onAuth({ url: `https://cursor.com/loginDeepControl?${params.toString()}` });
	for (let attempt = 0; attempt < 150; attempt++) {
		if (callbacks.signal?.aborted) throw new Error("Cursor login was aborted");
		await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 1.2 ** attempt, 10_000)));
		const response = await fetch(`https://api2.cursor.sh/auth/poll?uuid=${uuid}&verifier=${verifier}`, { signal: callbacks.signal });
		if (response.status === 404) continue;
		if (!response.ok) throw new Error(`Cursor login failed: ${response.status}`);
		const data: unknown = await response.json();
		if (!isJsonValue(data)) throw new Error("Cursor login returned invalid data");
		const access = stringValue(data, "accessToken");
		const refresh = stringValue(data, "refreshToken");
		if (!access || !refresh) throw new Error("Cursor login returned no tokens");
		return { access, refresh, expires: tokenExpiry(access) };
	}
	throw new Error("Cursor login timed out");
}

async function refreshCursorToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const response = await fetch("https://api2.cursor.sh/auth/exchange_user_api_key", {
		method: "POST",
		headers: { Authorization: `Bearer ${credentials.refresh}`, "Content-Type": "application/json" },
		body: "{}",
	});
	if (!response.ok) throw new Error(`Cursor token refresh failed: ${response.status}`);
	const data: unknown = await response.json();
	if (!isJsonValue(data)) throw new Error("Cursor token refresh returned invalid data");
	const access = stringValue(data, "accessToken");
	if (!access) throw new Error("Cursor token refresh returned no access token");
	return { access, refresh: stringValue(data, "refreshToken") ?? credentials.refresh, expires: tokenExpiry(access) };
}

function tokenExpiry(token: string): number {
	try {
		const payload = token.split(".")[1];
		if (!payload) return Date.now() + 3_600_000;
		const decoded = Buffer.from(payload, "base64url").toString("utf8");
		const parsed = parseJson(decoded);
		const expires = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && typeof parsed.exp === "number" ? parsed.exp : undefined;
		return expires ? expires * 1000 - 300_000 : Date.now() + 3_600_000;
	} catch {
		return Date.now() + 3_600_000;
	}
}

async function readCursorToken(): Promise<string | undefined> {
	if (process.env.CURSOR_ACCESS_TOKEN) return process.env.CURSOR_ACCESS_TOKEN;
	try {
		const text = await readFile(join(homedir(), ".pi", "agent", "auth.json"), "utf8");
		const parsed = parseJson(text);
		return stringValue(objectValue(parsed, "cursor"), "access");
	} catch {
		return undefined;
	}
}

function streamWithOmp(model: Model<Api>, context: Context, options: SimpleStreamOptions | undefined): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void run();
	return stream;

	async function run(): Promise<void> {
	const state: StreamState = {
		partial: modelMessage(model),
		mappedContent: new Map(),
		stderr: "",
		settled: false,
	};
	stream.push({ type: "start", partial: { ...state.partial } });

	const workDir = await mkdtemp(join(tmpdir(), "pi-cursor-omp-"));
	const systemPromptPath = join(workDir, "system-prompt.md");
	if (context.systemPrompt) await writeFile(systemPromptPath, context.systemPrompt, "utf8");

	const token = await readCursorToken();
	const env = { ...process.env };
	if (token) env.CURSOR_ACCESS_TOKEN = token;
	const args = [
		"-p",
		"--no-session",
		"--no-extensions",
		"--mode",
		"json",
		"--model",
		`cursor/${model.id}`,
		"--thinking",
		options?.reasoning ?? "off",
		"--cwd",
		process.cwd(),
	];
	if (context.systemPrompt) args.push("--append-system-prompt", systemPromptPath);
	args.push(buildPrompt(context));

	let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
	let lineBuffer = "";
	let cleanupAbort: (() => void) | undefined;

	const finish = async (errorMessage?: string): Promise<void> => {
		if (state.settled) return;
		state.settled = true;
		cleanupAbort?.();
		await rm(workDir, { recursive: true, force: true });
		if (errorMessage) {
			const error: AssistantMessage = {
				...state.partial,
				stopReason: "error",
				errorMessage,
			timestamp: Date.now(),
			};
			stream.push({ type: "error", reason: "error", error });
			stream.end(error);
			return;
		}
		addFinalText(state, stream);
		const reason = finishReason(state.finalMessage);
		const message: AssistantMessage = {
			...state.partial,
			content: [...state.partial.content],
			usage: usageFromMessage(state.finalMessage),
			stopReason: reason,
			timestamp: Date.now(),
		};
		stream.push({ type: "done", reason, message });
		stream.end(message);
	};

	const abort = (): void => {
		if (state.settled) return;
		child?.kill("SIGTERM");
		void finish("Request was aborted");
	};
	if (options?.signal) {
		if (options.signal.aborted) abort();
		else {
			options.signal.addEventListener("abort", abort, { once: true });
			cleanupAbort = () => options.signal?.removeEventListener("abort", abort);
		}
	}

	try {
		child = spawn("omp", args, { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			lineBuffer += chunk;
			const lines = lineBuffer.split("\n");
			lineBuffer = lines.pop() ?? "";
			for (const line of lines) consumeLine(line);
		});
		child.stderr.on("data", (chunk: string) => {
			state.stderr = `${state.stderr}${chunk}`.slice(-4000);
		});
		child.on("error", (error) => {
			void finish(error.message);
		});
		child.on("close", (code) => {
			if (lineBuffer.trim()) consumeLine(lineBuffer);
			if (state.settled) return;
			if (code !== 0) void finish(`omp exited with code ${code}: ${state.stderr.trim()}`.trim());
			else if (!state.finalMessage) void finish(`omp produced no final response${state.stderr ? `: ${state.stderr.trim()}` : ""}`);
			else void finish();
		});
	} catch (error) {
		void finish(error instanceof Error ? error.message : String(error));
	}
	return;

	function consumeLine(line: string): void {
		const value = parseJson(line);
		if (!value) return;
		const type = stringValue(value, "type");
		if (type === "message_update") {
			const event = objectValue(value, "assistantMessageEvent");
			if (event) consumeAssistantEvent(state, stream, event);
			return;
		}
		if (type === "message_end" || type === "turn_end") {
			const message = objectValue(value, "message");
			if (message && stringValue(message, "role") === "assistant") state.finalMessage = message;
			return;
		}
		if (type === "error") {
			const message = stringValue(value, "message") ?? "Cursor subprocess failed";
			void finish(message);
		}
	}
	}
}

const modelInput: ("text" | "image")[] = ["text", "image"];

const models = [
	{ id: "gpt-5.6-luna", contextWindow: 128_000 },
	{ id: "gpt-5.6-terra", contextWindow: 200_000 },
	{ id: "gpt-5.6-sol", contextWindow: 200_000 },
	{ id: "cursor-grok-4.5", contextWindow: 200_000 },
].map(({ id, contextWindow }) => ({
	id,
	name: `${id} (OMP Cursor)`,
	reasoning: true,
	thinkingLevelMap: { xhigh: "xhigh", max: "max" },
	input: modelInput,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow,
	maxTokens: 64_000,
}));

export default function register(pi: ExtensionAPI): void {
	pi.registerProvider("cursor", {
		name: "Cursor via OMP harness",
		baseUrl: "https://api.cursor.com",
		api: "cursor-agent",
		models,
		streamSimple: streamWithOmp,
		oauth: {
			name: "Cursor",
			login: cursorLogin,
			refreshToken: refreshCursorToken,
			getApiKey: (credentials) => credentials.access,
		},
	});
}
