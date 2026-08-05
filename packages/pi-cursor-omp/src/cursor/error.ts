type ErrorOptions = {
	status?: number;
	cause?: unknown;
	provider?: string;
	kind?: string;
};

class CursorError extends Error {
	readonly status?: number;

	constructor(message: string, options: ErrorOptions = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.status = options.status;
	}
}

export class ProviderResponseError extends CursorError {}
export class ValidationError extends CursorError {}
export class MissingApiKeyError extends CursorError {
	constructor(_provider?: string, message = "Missing API key") {
		super(message);
	}
}
export class AbortError extends CursorError {
	constructor(message = "Request aborted") {
		super(message);
	}
}
export class StreamTimeoutError extends CursorError {}

export async function finalize(
	error: unknown,
	context: { api: string; signal?: AbortSignal },
): Promise<{ stopReason: "error" | "aborted"; message: string; status?: number; id?: number }> {
	const aborted = context.signal?.aborted === true || error instanceof AbortError;
	const message = error instanceof Error ? error.message : String(error);
	return {
		stopReason: aborted ? "aborted" : "error",
		message,
		...(error instanceof CursorError && error.status !== undefined ? { status: error.status } : {}),
	};
}
