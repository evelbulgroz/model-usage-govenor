import { ModelUsageError } from '../policy/errors.ts';

export interface RoutePricing {
	status: 'known' | 'unknown';
	inputMicrousdPerMillionTokens?: number;
	outputMicrousdPerMillionTokens?: number;
	cacheReadMicrousdPerMillionTokens?: number;
	cacheWrite5mMicrousdPerMillionTokens?: number;
	longContextPromptTokenThreshold?: number;
	longContextThresholdInclusive?: boolean;
	longContextInputMicrousdPerMillionTokens?: number;
	longContextOutputMicrousdPerMillionTokens?: number;
	longContextCacheReadMicrousdPerMillionTokens?: number;
	longContextCacheWrite5mMicrousdPerMillionTokens?: number;
	fixedRequestMicrousd?: number;
	premiumRequestUnits?: number;
	effectiveDate?: string;
	citationUrl?: string;
}

export interface PriceComponents {
	readonly inputMicrousd: number;
	readonly outputMicrousd: number;
	readonly fixedMicrousd: number;
	readonly cacheReadMicrousd?: number;
	readonly cacheWriteMicrousd?: number;
}

export interface PriceResult {
	readonly costMicrousd: number | 'unknown';
	readonly premiumRequestUnits: number;
	readonly components?: PriceComponents;
}

function integer(value: unknown, name: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new TypeError(`${name} must be a non-negative safe integer`);
	}
	return value;
}

function checkedAdd(left: number, right: number): number {
	const value = left + right;
	if (!Number.isSafeInteger(value)) throw new RangeError('Pricing arithmetic overflow');
	return value;
}

function roundedComponent(tokens: unknown, rate: unknown): number {
	const t = integer(tokens, 'tokens');
	const r = integer(rate, 'rate');
	if (t === 0 || r === 0) return 0;
	const product = BigInt(t) * BigInt(r);
	const rounded = (product + 999_999n) / 1_000_000n;
	if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Pricing arithmetic overflow');
	return Number(rounded);
}

/** One band prices the whole request. The size is uncached input plus cache read plus cache write. */
function ratesForPromptSize(pricing: RoutePricing, promptSizeTokens: number | undefined): RoutePricing {
	const threshold = pricing.longContextPromptTokenThreshold;
	if (threshold === undefined) return pricing;
	if (promptSizeTokens === undefined) {
		throw new TypeError('promptSizeTokens is required when pricing has a long-context threshold');
	}
	const size = integer(promptSizeTokens, 'promptSizeTokens');
	if (typeof pricing.longContextThresholdInclusive !== 'boolean') {
		throw new TypeError('longContextThresholdInclusive must be a boolean');
	}
	const long = pricing.longContextThresholdInclusive ? size >= threshold : size > threshold;
	if (!long) return pricing;
	return {
		...pricing,
		inputMicrousdPerMillionTokens: pricing.longContextInputMicrousdPerMillionTokens,
		outputMicrousdPerMillionTokens: pricing.longContextOutputMicrousdPerMillionTokens,
		cacheReadMicrousdPerMillionTokens: pricing.longContextCacheReadMicrousdPerMillionTokens,
		cacheWrite5mMicrousdPerMillionTokens: pricing.longContextCacheWrite5mMicrousdPerMillionTokens,
	};
}

export function calculatePrice({
	promptTokens,
	completionTokens,
	cacheReadTokens = 0,
	cacheWriteTokens = 0,
	promptSizeTokens,
	pricing,
	premiumRequestUnits,
	metered = false,
	hardCostCeiling = false,
}: {
	promptTokens: number;
	completionTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	promptSizeTokens?: number;
	pricing?: RoutePricing | null;
	premiumRequestUnits?: number;
	metered?: boolean;
	hardCostCeiling?: boolean;
}): PriceResult {
	void metered;
	const validPrompt = integer(promptTokens, 'promptTokens');
	const validCompletion = integer(completionTokens, 'completionTokens');
	const validCacheRead = integer(cacheReadTokens, 'cacheReadTokens');
	const validCacheWrite = integer(cacheWriteTokens, 'cacheWriteTokens');
	const units = integer(
		premiumRequestUnits ?? pricing?.premiumRequestUnits ?? 0,
		'premiumRequestUnits',
	);
	if (!pricing || pricing.status === 'unknown') {
		if (hardCostCeiling) {
			throw new ModelUsageError(
				'ERR_COST_BUDGET_EXCEEDED',
				'Route has no calculable price under an active monetary ceiling',
				{ reason: 'unknown-pricing' },
			);
		}
		return Object.freeze({ costMicrousd: 'unknown', premiumRequestUnits: units });
	}
	const rates = ratesForPromptSize(pricing, promptSizeTokens);
	const output = roundedComponent(
		validCompletion,
		integer(rates.outputMicrousdPerMillionTokens, 'outputMicrousdPerMillionTokens'),
	);
	const fixed = integer(pricing.fixedRequestMicrousd ?? 0, 'fixedRequestMicrousd');
	let billedPromptTokens = validPrompt;
	let cacheRead = 0;
	let cacheWrite = 0;
	const readRate = rates.cacheReadMicrousdPerMillionTokens;
	if (validCacheRead > 0 || validCacheWrite > 0) {
		if (validCacheWrite > 0) {
			cacheWrite = roundedComponent(
				validCacheWrite,
				integer(rates.cacheWrite5mMicrousdPerMillionTokens, 'cacheWrite5mMicrousdPerMillionTokens'),
			);
		}
		// A missing read rate must not invent a discount. Those tokens stay on the input rate.
		if (validCacheRead > 0 && readRate === undefined) {
			billedPromptTokens = checkedAdd(billedPromptTokens, validCacheRead);
		} else if (readRate !== undefined) {
			cacheRead = roundedComponent(
				validCacheRead,
				integer(readRate, 'cacheReadMicrousdPerMillionTokens'),
			);
		}
	}
	const input = roundedComponent(
		billedPromptTokens,
		integer(rates.inputMicrousdPerMillionTokens, 'inputMicrousdPerMillionTokens'),
	);
	return Object.freeze({
		costMicrousd: checkedAdd(checkedAdd(checkedAdd(input, output), fixed), checkedAdd(cacheRead, cacheWrite)),
		premiumRequestUnits: units,
		components: Object.freeze({
			inputMicrousd: input,
			outputMicrousd: output,
			fixedMicrousd: fixed,
			...(validCacheRead > 0 && readRate !== undefined ? { cacheReadMicrousd: cacheRead } : {}),
			...(validCacheWrite > 0 ? { cacheWriteMicrousd: cacheWrite } : {}),
		}),
	});
}

/**
 * A cold prompt-cache prefix is billed at the 5-minute write rate, above the base input rate.
 * Reserve that write so a cache miss still reconciles. The size stays the full prompt.
 */
export function calculateReservationPrice({
	promptTokens,
	completionTokens,
	promptSizeTokens,
	pricing,
	cacheWriteEligible = false,
	premiumRequestUnits,
	metered = false,
	hardCostCeiling = false,
}: {
	promptTokens: number;
	completionTokens: number;
	promptSizeTokens?: number;
	pricing?: RoutePricing | null;
	cacheWriteEligible?: boolean;
	premiumRequestUnits?: number;
	metered?: boolean;
	hardCostCeiling?: boolean;
}): PriceResult {
	if (cacheWriteEligible === true) {
		return calculatePrice({
			promptTokens: 0,
			cacheWriteTokens: promptTokens,
			promptSizeTokens,
			completionTokens,
			pricing,
			premiumRequestUnits,
			metered,
			hardCostCeiling,
		});
	}
	return calculatePrice({
		promptTokens,
		promptSizeTokens,
		completionTokens,
		pricing,
		premiumRequestUnits,
		metered,
		hardCostCeiling,
	});
}
