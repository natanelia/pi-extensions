import { randomUUID } from "node:crypto";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-coding-agent";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	piEscapeRegexLiteral,
	piJoinPath,
	piLimit,
	piReadPath,
	piTimeout,
} from "./cursor/exec-modern.js";
import type { CursorExecHandlers, CursorMcpCall } from "./cursor/types.js";

function toolResult(
	toolCallId: string,
	toolName: string,
	content: ToolResultMessage["content"],
	details: ToolResultMessage["details"],
	isError: boolean,
): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content, details, isError, timestamp: Date.now() };
}

async function execute(
	toolCallId: string,
	toolName: string,
	run: () => Promise<{ content: ToolResultMessage["content"]; details: ToolResultMessage["details"] }>,
): Promise<ToolResultMessage> {
	try {
		const result = await run();
		return toolResult(toolCallId, toolName, result.content, result.details, false);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return toolResult(toolCallId, toolName, [{ type: "text", text: message }], undefined, true);
	}
}

function invalid(call: CursorMcpCall, message: string): Promise<ToolResultMessage> {
	return Promise.resolve(toolResult(call.toolCallId, call.toolName, [{ type: "text", text: message }], undefined, true));
}

function legacyId(value: string | undefined): string {
	return value || randomUUID();
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
	const value = args[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
	const value = args[key];
	return typeof value === "boolean" ? value : undefined;
}

function editList(value: unknown): { oldText: string; newText: string }[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const edits: { oldText: string; newText: string }[] = [];
	for (const edit of value) {
		if (typeof edit !== "object" || edit === null) return undefined;
		const oldText = Reflect.get(edit, "oldText");
		const newText = Reflect.get(edit, "newText");
		if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
		edits.push({ oldText, newText });
	}
	return edits.length > 0 ? edits : undefined;
}

export function createCursorExecHandlers(cwd: string, context: Context): CursorExecHandlers {
	const available = new Set(context.tools?.map((tool) => tool.name) ?? []);
	const read = createReadTool(cwd);
	const bash = createBashTool(cwd);
	const edit = createEditTool(cwd);
	const write = createWriteTool(cwd);
	const grep = createGrepTool(cwd);
	const find = createFindTool(cwd);
	const ls = createLsTool(cwd);
	const handlers: CursorExecHandlers = {};

	if (available.has("read")) {
		handlers.piRead = ({ args, toolCallId }) => execute(toolCallId, "read", () => read.execute(toolCallId, args));
		handlers.read = (args) => {
			const toolCallId = legacyId(args.toolCallId);
			const path = piReadPath(args.path, args.offset, args.limit);
			if (path === null) return Promise.resolve(toolResult(toolCallId, "read", [{ type: "text", text: "" }], undefined, false));
			return execute(toolCallId, "read", () => read.execute(toolCallId, { path }));
		};
	}
	if (available.has("bash")) {
		handlers.piBash = ({ args, toolCallId }) => execute(toolCallId, "bash", () => bash.execute(toolCallId, {
			command: args.command,
			timeout: piTimeout(args.timeout),
		}));
		handlers.shell = (args) => {
			const toolCallId = legacyId(args.toolCallId);
			return execute(toolCallId, "bash", () => bash.execute(toolCallId, {
				command: args.command,
				timeout: piTimeout(args.timeout),
			}));
		};
	}
	if (available.has("edit")) handlers.piEdit = ({ args, toolCallId }) => execute(toolCallId, "edit", () => edit.execute(toolCallId, args));
	if (available.has("write")) {
		handlers.piWrite = ({ args, toolCallId }) => execute(toolCallId, "write", () => write.execute(toolCallId, args));
		handlers.write = (args) => {
			const toolCallId = legacyId(args.toolCallId);
			const content = args.fileText ?? new TextDecoder().decode(args.fileBytes ?? new Uint8Array());
			return execute(toolCallId, "write", () => write.execute(toolCallId, { path: args.path, content }));
		};
	}
	if (available.has("grep")) {
		handlers.piGrep = ({ args, toolCallId }) => execute(toolCallId, "grep", () => grep.execute(toolCallId, {
			pattern: args.literal ? piEscapeRegexLiteral(args.pattern) : args.pattern,
			path: args.glob ? piJoinPath(args.path, args.glob) : args.path,
			ignoreCase: args.ignoreCase,
			context: args.context,
			limit: piLimit(args.limit),
		}));
		handlers.grep = (args) => {
			const toolCallId = legacyId(args.toolCallId);
			return execute(toolCallId, "grep", () => grep.execute(toolCallId, {
				pattern: args.pattern,
				path: args.path || ".",
				glob: args.glob || undefined,
				ignoreCase: args.caseInsensitive,
				context: args.context,
			}));
		};
	}
	if (available.has("find")) handlers.piFind = ({ args, toolCallId }) => execute(toolCallId, "find", () => find.execute(toolCallId, args));
	if (available.has("ls")) {
		handlers.piLs = ({ args, toolCallId }) => execute(toolCallId, "ls", () => ls.execute(toolCallId, args));
		handlers.ls = (args) => {
			const toolCallId = legacyId(args.toolCallId);
			return execute(toolCallId, "ls", () => ls.execute(toolCallId, { path: args.path }));
		};
	}

	handlers.mcpApprovalPreflight = async (call) => available.has(call.toolName);
	handlers.mcp = (call) => {
		const name = call.toolName;
		if (!available.has(name)) return invalid(call, `Tool "${name}" is not available`);
		if (name === "read") {
			const path = stringArg(call.args, "path");
			if (!path) return invalid(call, "read.path must be a string");
			return execute(call.toolCallId, name, () => read.execute(call.toolCallId, {
				path,
				offset: numberArg(call.args, "offset"),
				limit: numberArg(call.args, "limit"),
			}));
		}
		if (name === "bash") {
			const command = stringArg(call.args, "command");
			if (!command) return invalid(call, "bash.command must be a string");
			return execute(call.toolCallId, name, () => bash.execute(call.toolCallId, { command, timeout: numberArg(call.args, "timeout") }));
		}
		if (name === "edit") {
			const path = stringArg(call.args, "path");
			const edits = editList(call.args.edits);
			if (!path || !edits) return invalid(call, "edit requires path and edits");
			return execute(call.toolCallId, name, () => edit.execute(call.toolCallId, { path, edits }));
		}
		if (name === "write") {
			const path = stringArg(call.args, "path");
			const content = stringArg(call.args, "content");
			if (!path || content === undefined) return invalid(call, "write requires path and content");
			return execute(call.toolCallId, name, () => write.execute(call.toolCallId, { path, content }));
		}
		if (name === "grep") {
			const pattern = stringArg(call.args, "pattern");
			if (!pattern) return invalid(call, "grep.pattern must be a string");
			return execute(call.toolCallId, name, () => grep.execute(call.toolCallId, {
				pattern,
				path: stringArg(call.args, "path"),
				glob: stringArg(call.args, "glob"),
				ignoreCase: booleanArg(call.args, "ignoreCase"),
				literal: booleanArg(call.args, "literal"),
				context: numberArg(call.args, "context"),
				limit: numberArg(call.args, "limit"),
			}));
		}
		if (name === "find") {
			const pattern = stringArg(call.args, "pattern");
			if (!pattern) return invalid(call, "find.pattern must be a string");
			return execute(call.toolCallId, name, () => find.execute(call.toolCallId, {
				pattern,
				path: stringArg(call.args, "path"),
				limit: numberArg(call.args, "limit"),
			}));
		}
		if (name === "ls") return execute(call.toolCallId, name, () => ls.execute(call.toolCallId, {
			path: stringArg(call.args, "path"),
			limit: numberArg(call.args, "limit"),
		}));
		return invalid(call, `Tool "${name}" cannot be executed by the Cursor bridge`);
	};

	return handlers;
}
