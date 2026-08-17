import type {
	Api,
	AssistantMessage as PiAssistantMessage,
	Context as PiContext,
	ImageContent,
	Message as PiMessage,
	Model as PiModel,
	SimpleStreamOptions,
	Usage,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
	DeleteArgs,
	DeleteResult,
	DiagnosticsArgs,
	DiagnosticsResult,
	GrepArgs,
	GrepResult,
	LsArgs,
	LsResult,
	McpResult,
	PiBashExecArgs,
	PiBashExecResult,
	PiEditExecArgs,
	PiEditExecResult,
	PiFindExecArgs,
	PiFindExecResult,
	PiGrepExecArgs,
	PiGrepExecResult,
	PiLsExecArgs,
	PiLsExecResult,
	PiReadExecArgs,
	PiReadExecResult,
	PiWriteExecArgs,
	PiWriteExecResult,
	ReadArgs,
	ReadResult,
	ShellArgs,
	ShellResult,
	WriteArgs,
	WriteResult,
} from "./agent_pb.js";

export type {
	Api,
	ImageContent,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
};

type DeveloperMessage = {
	role: "developer";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
};

export type CursorThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type CursorModelIds = {
	/** Model ID to use when reasoning is disabled or no effort was selected. */
	default: string;
	/** Model IDs advertised by Cursor for each available reasoning effort. */
	efforts: Partial<Record<Exclude<CursorThinkingLevel, "off">, string>>;
};

export type Model<TApi extends Api> = PiModel<TApi> & {
	requestModelId?: string;
	cursorMaxMode?: boolean;
	cursorModelIds?: CursorModelIds;
};
export type Message = PiMessage | DeveloperMessage;
export type Context = Omit<PiContext, "systemPrompt" | "messages"> & {
	systemPrompt?: string[];
	messages: Message[];
};
export type AssistantMessage = Omit<PiAssistantMessage, "usage"> & {
	usage: Usage & { contextTokens?: number };
	duration?: number;
	ttft?: number;
	errorStatus?: number;
	errorId?: number;
};

export interface CursorOptions extends SimpleStreamOptions {
	customSystemPrompt?: string;
	conversationId?: string;
	execHandlers?: CursorExecHandlers;
	onToolResult?: CursorToolResultHandler;
}

export type StreamOptions = CursorOptions;
export type StreamFunction<TApi extends Api> = (
	model: Model<TApi>,
	context: Context,
	options?: CursorOptions,
) => import("@earendil-works/pi-ai").AssistantMessageEventStream;

export type CursorExecHandlerResult<T> = { result: T; toolResult?: ToolResultMessage } | T | ToolResultMessage;
export type CursorToolResultHandler = (
	result: ToolResultMessage,
) => ToolResultMessage | undefined | Promise<ToolResultMessage | undefined>;

export interface CursorExecPairing {
	toolCallId: string;
	toolName: string;
}

export interface CursorMcpCall {
	name: string;
	providerIdentifier: string;
	toolName: string;
	toolCallId: string;
	args: Record<string, unknown>;
	rawArgs: Record<string, Uint8Array>;
	approvalOnly?: boolean;
}

export interface CursorTodoSnapshotItem {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned";
}

export interface CursorTodoSnapshot {
	todos: CursorTodoSnapshotItem[];
	merged: boolean;
}

export type CursorTodoSyncHandler = (
	snapshot: CursorTodoSnapshot | null,
	toolCallId: string,
	error: string | null,
) => ToolResultMessage;

export interface CursorShellStreamCallbacks {
	onStdout(data: string): void;
	onStderr(data: string): void;
}

export interface CursorPiCall<TArgs> {
	args: TArgs;
	toolCallId: string;
}

export interface CursorMcpResource {
	uri: string;
	name?: string;
	description?: string;
	mimeType?: string;
	server: string;
}

export interface CursorMcpResourceContent {
	uri: string;
	name?: string;
	description?: string;
	mimeType?: string;
	text?: string;
	blob?: Uint8Array;
	downloadPath?: string;
}

export interface CursorExecHandlers {
	read?: (args: ReadArgs) => Promise<CursorExecHandlerResult<ReadResult>>;
	ls?: (args: LsArgs) => Promise<CursorExecHandlerResult<LsResult>>;
	grep?: (args: GrepArgs) => Promise<CursorExecHandlerResult<GrepResult>>;
	write?: (args: WriteArgs) => Promise<CursorExecHandlerResult<WriteResult>>;
	delete?: (args: DeleteArgs) => Promise<CursorExecHandlerResult<DeleteResult>>;
	shell?: (args: ShellArgs) => Promise<CursorExecHandlerResult<ShellResult>>;
	shellStream?: (
		args: ShellArgs,
		callbacks: CursorShellStreamCallbacks,
	) => Promise<CursorExecHandlerResult<ShellResult>>;
	diagnostics?: (args: DiagnosticsArgs) => Promise<CursorExecHandlerResult<DiagnosticsResult>>;
	mcp?: (call: CursorMcpCall) => Promise<CursorExecHandlerResult<McpResult>>;
	mcpApprovalPreflight?: (call: CursorMcpCall) => Promise<boolean>;
	piRead?: (call: CursorPiCall<PiReadExecArgs>) => Promise<CursorExecHandlerResult<PiReadExecResult>>;
	piBash?: (call: CursorPiCall<PiBashExecArgs>) => Promise<CursorExecHandlerResult<PiBashExecResult>>;
	piEdit?: (call: CursorPiCall<PiEditExecArgs>) => Promise<CursorExecHandlerResult<PiEditExecResult>>;
	piWrite?: (call: CursorPiCall<PiWriteExecArgs>) => Promise<CursorExecHandlerResult<PiWriteExecResult>>;
	piGrep?: (call: CursorPiCall<PiGrepExecArgs>) => Promise<CursorExecHandlerResult<PiGrepExecResult>>;
	piFind?: (call: CursorPiCall<PiFindExecArgs>) => Promise<CursorExecHandlerResult<PiFindExecResult>>;
	piLs?: (call: CursorPiCall<PiLsExecArgs>) => Promise<CursorExecHandlerResult<PiLsExecResult>>;
	listMcpResources?: (args: { server?: string }) => Promise<CursorMcpResource[]>;
	readMcpResource?: (args: {
		server: string;
		uri: string;
		downloadPath?: string;
	}) => Promise<CursorMcpResourceContent | null>;
	todoSync?: CursorTodoSyncHandler;
	onToolResult?: CursorToolResultHandler;
}
