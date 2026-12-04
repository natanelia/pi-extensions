export const POST_COMPACTION_TOKEN_SENTINEL = Number.POSITIVE_INFINITY;

export interface ModelCostTierLike {
	inputTokensAbove: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface ModelCostLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	tiers?: readonly ModelCostTierLike[];
}

export interface CompactionModelLike {
	provider?: string;
	id?: string;
	contextWindow?: number;
	cost?: ModelCostLike;
}

export interface SmartThresholdInput {
	defaultThresholdTokens: number;
	idleThresholdTokens?: number;
	modelThresholds?: Record<string, number>;
	respectCostTiers?: boolean;
	model?: CompactionModelLike;
}

export interface ResolvedSmartThresholds {
	/** Mid-task (toolUse) ceiling: avoid interrupting active read/edit loops early. */
	activeTokens: number;
	/** Idle-boundary (stop) ceiling: tidy up cleanly after a task completes while prompt cache is warm. */
	idleTokens: number;
	/** Price-tier cliff cap if derived from model.cost.tiers (undefined for flat-priced models). */
	priceCliffCap?: number;
	/** True if an explicit modelThresholds entry matched this model. */
	hasExplicitOverride: boolean;
}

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

export function resolveModelThresholdTokens(
	defaultThresholdTokens: number,
	modelThresholds: Record<string, number> | undefined,
	model: { provider?: string; id?: string } | undefined,
): number {
	const match = findExplicitModelThreshold(modelThresholds, model);
	return match ?? defaultThresholdTokens;
}

function findExplicitModelThreshold(
	modelThresholds: Record<string, number> | undefined,
	model: { provider?: string; id?: string } | undefined,
): number | undefined {
	if (!modelThresholds || !model?.provider || !model?.id) {
		return undefined;
	}
	const fullId = `${model.provider}/${model.id}`;
	const exact = modelThresholds[fullId];
	if (typeof exact === "number" && Number.isSafeInteger(exact) && exact > 0) {
		return exact;
	}

	let bestMatchLen = -1;
	let bestThreshold: number | undefined;
	for (const [pattern, threshold] of Object.entries(modelThresholds)) {
		if (!pattern || typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0) {
			continue;
		}
		if (fullId.startsWith(pattern) && pattern.length > bestMatchLen) {
			bestMatchLen = pattern.length;
			bestThreshold = threshold;
		}
	}
	return bestThreshold;
}

/**
 * Inspect model.cost.tiers for a real price increase cliff (e.g. Haiku 5.5 at 100k,
 * GPT-6.1/6.2 at 272k, legacy Claude 4 at 200k). Flat-priced 300k/1M models return undefined.
 */
export function resolvePriceCliffCap(cost: ModelCostLike | undefined): number | undefined {
	if (!cost?.tiers || cost.tiers.length === 0) {
		return undefined;
	}
	const baseIn = cost.input ?? 0;
	const baseOut = cost.output ?? 0;
	const baseCr = cost.cacheRead ?? 0;
	const baseCw = cost.cacheWrite ?? 0;

	let lowestCliff = Number.POSITIVE_INFINITY;
	for (const tier of cost.tiers) {
		const above = tier.inputTokensAbove;
		if (typeof above !== "number" || !Number.isFinite(above) || above <= 0) continue;
		const increasesPrice =
			(tier.input ?? baseIn) > baseIn ||
			(tier.output ?? baseOut) > baseOut ||
			(tier.cacheRead ?? baseCr) > baseCr ||
			(tier.cacheWrite ?? baseCw) > baseCw;
		if (increasesPrice && above < lowestCliff) {
			lowestCliff = above;
		}
	}
	if (!Number.isFinite(lowestCliff)) {
		return undefined;
	}
	const margin = Math.min(20_000, Math.max(8_000, Math.round(lowestCliff * 0.08)));
	return Math.max(32_000, lowestCliff - margin);
}

export function resolveSmartThresholds(input: SmartThresholdInput): ResolvedSmartThresholds {
	const explicitOverride = findExplicitModelThreshold(input.modelThresholds, input.model);
	const baseActive = explicitOverride ?? input.defaultThresholdTokens;
	const priceCliffCap =
		explicitOverride === undefined && input.respectCostTiers !== false
			? resolvePriceCliffCap(input.model?.cost)
			: undefined;

	const contextWindow =
		typeof input.model?.contextWindow === "number" &&
		Number.isFinite(input.model.contextWindow) &&
		input.model.contextWindow > 0
			? input.model.contextWindow
			: undefined;

	// Keep pi-compact-at's window backstop at 88% so Pi-Bolt's native 85% prepareNextTurn
	// compacts cleanly between tool turns (without aborting in-flight turns) on <=300k windows.
	const windowActiveCap = contextWindow ? Math.floor(contextWindow * 0.88) : Number.POSITIVE_INFINITY;
	const activeTokens = Math.min(
		baseActive,
		priceCliffCap ?? Number.POSITIVE_INFINITY,
		windowActiveCap,
	);

	let idleTokens = activeTokens;
	if (input.idleThresholdTokens !== undefined && input.idleThresholdTokens > 0) {
		const windowIdleCap = contextWindow ? Math.floor(contextWindow * 0.75) : Number.POSITIVE_INFINITY;
		idleTokens = Math.min(activeTokens, input.idleThresholdTokens, windowIdleCap);
	}

	return {
		activeTokens,
		idleTokens,
		...(priceCliffCap !== undefined ? { priceCliffCap } : {}),
		hasExplicitOverride: explicitOverride !== undefined,
	};
}
