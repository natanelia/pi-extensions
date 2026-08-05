export function cursorConnectErrorMessage(code: string, message: string, hasOutput = false): string {
	if (!hasOutput && code.toLowerCase() === "unavailable") {
		return `Cursor service unavailable (Connect error ${code}): ${message}`;
	}
	return `Connect error ${code}: ${message}`;
}

export function cursorIncompleteStreamErrorMessage(hasOutput: boolean): string {
	return hasOutput
		? "Cursor stream ended before turnEnded"
		: "Cursor stream ended before a terminal response event (turnEnded)";
}
