import { calculatePrice, type RoutePricing } from '../routing/pricing.ts';

type TurnUsage = {
	inputTokens: number;
	cachedInputTokens: number;
	cacheWriteInputTokens: number | null;
	outputTokens: number;
};

/** Rate-card estimate from aggregate usage, not an itemized provider bill. */
export function estimatePilotCodexTurn(usage: TurnUsage, pricing: RoutePricing): number | undefined {
	if (pricing.status !== 'known' || (pricing.fixedRequestMicrousd ?? 0) !== 0) return undefined;
	const { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens } = usage;
	const cacheWriteTokens = cacheWriteInputTokens ?? 0;
	const threshold = pricing.longContextPromptTokenThreshold;
	const aggregateSize = inputTokens + cacheWriteTokens;
	if (!Number.isSafeInteger(aggregateSize)) return undefined;
	const longPossible = threshold !== undefined && (cacheWriteInputTokens === null ||
		(pricing.longContextThresholdInclusive ? aggregateSize >= threshold : aggregateSize > threshold));
	const max = (base: number | undefined, long: number | undefined) =>
		base === undefined || long === undefined ? undefined : Math.max(base, long);
	const input = max(pricing.inputMicrousdPerMillionTokens, pricing.longContextInputMicrousdPerMillionTokens);
	const output = max(pricing.outputMicrousdPerMillionTokens, pricing.longContextOutputMicrousdPerMillionTokens);
	if (longPossible && (input === undefined || output === undefined)) return undefined;
	const rates = longPossible ? {
		status: 'known' as const,
		inputMicrousdPerMillionTokens: input,
		outputMicrousdPerMillionTokens: output,
		cacheReadMicrousdPerMillionTokens: max(
			pricing.cacheReadMicrousdPerMillionTokens ?? pricing.inputMicrousdPerMillionTokens,
			pricing.longContextCacheReadMicrousdPerMillionTokens ?? pricing.longContextInputMicrousdPerMillionTokens,
		),
		cacheWrite5mMicrousdPerMillionTokens: max(
			pricing.cacheWrite5mMicrousdPerMillionTokens, pricing.longContextCacheWrite5mMicrousdPerMillionTokens,
		),
	} : { ...pricing, longContextPromptTokenThreshold: undefined };
	const price = calculatePrice({
		promptTokens: inputTokens - cachedInputTokens, cacheReadTokens: cachedInputTokens,
		cacheWriteTokens, completionTokens: outputTokens, pricing: rates, hardCostCeiling: true,
	});
	return price.costMicrousd === 'unknown' ? undefined : price.costMicrousd;
}
