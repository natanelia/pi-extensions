export const POST_COMPACTION_TOKEN_SENTINEL = Number.POSITIVE_INFINITY;

export function hasCrossedCompactionThreshold(
	currentTokens: number,
	thresholdTokens: number,
	previousTokens: number | null | undefined,
): boolean {
	return (
		currentTokens > thresholdTokens &&
		(previousTokens === undefined || previousTokens === null || previousTokens <= thresholdTokens)
	);
}
