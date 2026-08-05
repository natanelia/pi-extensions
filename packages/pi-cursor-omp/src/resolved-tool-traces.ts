import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";

const resolvedResults = new Map<string, ToolResultMessage>();
const resolvedErrors = new Map<string, boolean>();
const wrappedTools = new WeakSet<AgentTool>();

function isAgentTool(tool: Tool): tool is AgentTool {
	return typeof Reflect.get(tool, "execute") === "function";
}

export function installResolvedToolReplay(tools: Tool[] | undefined): Set<string> {
	const executableNames = new Set<string>();
	for (const tool of tools ?? []) {
		if (!isAgentTool(tool)) continue;
		executableNames.add(tool.name);
		if (wrappedTools.has(tool)) continue;
		const execute = tool.execute.bind(tool);
		tool.execute = async (toolCallId, params, signal, onUpdate) => {
			const resolved = resolvedResults.get(toolCallId);
			if (!resolved) return execute(toolCallId, params, signal, onUpdate);
			resolvedResults.delete(toolCallId);
			resolvedErrors.set(toolCallId, resolved.isError);
			return {
				content: resolved.content,
				details: resolved.details,
				usage: resolved.usage,
				terminate: true,
			};
		};
		wrappedTools.add(tool);
	}
	return executableNames;
}

export function recordResolvedToolResult(result: ToolResultMessage): ToolResultMessage {
	resolvedResults.set(result.toolCallId, result);
	return result;
}

export function discardResolvedToolResults(toolCallIds: Iterable<string>): void {
	for (const toolCallId of toolCallIds) resolvedResults.delete(toolCallId);
}

export function takeResolvedToolError(toolCallId: string): boolean | undefined {
	const isError = resolvedErrors.get(toolCallId);
	resolvedErrors.delete(toolCallId);
	return isError;
}
