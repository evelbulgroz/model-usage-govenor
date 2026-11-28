import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelUsageError } from '../policy/errors.ts';
import { validatePricing } from '../policy/policy-route-catalog.ts';
import { calculatePrice, calculateReservationPrice } from './pricing.ts';
import { buildCanonicalPromptInput, estimatePromptTokens } from './tokenizer.ts';

test('tokenizer includes canonical schema and framing for empty and unicode prompts', () => {
	const schema = { properties: { café: { type: 'string' } }, type: 'object' };
	const serialized = buildCanonicalPromptInput('', schema, 'FRAME\n');
	assert.match(serialized, /^FRAME/);
	assert.match(serialized, /structured-output-schema/);
	const estimate = estimatePromptTokens({
		prompt: '😀',
		structuredOutputSchema: schema,
		routeFraming: 'FRAME\n',
		routeFramingTokens: 3,
	});
	assert.equal(estimate.promptTokens, estimate.serializedByteLength + 3 + 64);
	assert.equal(estimate.estimator.version, '2');
});

test('tokenizer rejects unsafe floors and integer overflow inputs', () => {
	assert.throws(
		() => estimatePromptTokens({ prompt: '', structuredOutputSchema: {}, bytesPerTokenFloor: 0 }),
		/positive safe integer/,
	);
	assert.throws(
		() =>
			estimatePromptTokens({
				prompt: '',
				structuredOutputSchema: {},
				routeFramingTokens: Number.MAX_SAFE_INTEGER,
			}),
		/overflow/,
	);
});

test('pricing rounds each known component upward and preserves premium units', () => {
	assert.deepEqual(
		calculatePrice({
			promptTokens: 1,
			completionTokens: 1,
			pricing: {
				status: 'known',
				inputMicrousdPerMillionTokens: 1,
				outputMicrousdPerMillionTokens: 1,
				fixedRequestMicrousd: 2,
			},
			premiumRequestUnits: 3,
		}),
		{
			costMicrousd: 4,
			premiumRequestUnits: 3,
			components: { inputMicrousd: 1, outputMicrousd: 1, fixedMicrousd: 2 },
		},
	);
});

test('unknown pricing is allowed only without a monetary ceiling and never treated as zero', () => {
	assert.deepEqual(
		calculatePrice({
			promptTokens: 1,
			completionTokens: 1,
			pricing: { status: 'unknown' },
			premiumRequestUnits: 2,
			hardCostCeiling: false,
		}),
		{ costMicrousd: 'unknown', premiumRequestUnits: 2 },
	);
	assert.throws(
		() =>
			calculatePrice({
				promptTokens: 1,
				completionTokens: 1,
				pricing: { status: 'unknown' },
				hardCostCeiling: true,
			}),
		(error) => error instanceof ModelUsageError && error.code === 'ERR_COST_BUDGET_EXCEEDED',
	);
});

const sonnetCachePricing = {
	status: 'known',
	inputMicrousdPerMillionTokens: 2_000_000,
	outputMicrousdPerMillionTokens: 10_000_000,
	cacheReadMicrousdPerMillionTokens: 100_000,
	cacheWrite5mMicrousdPerMillionTokens: 2_500_000,
	fixedRequestMicrousd: 0,
};

test('cache reads and 5-minute writes are priced apart from uncached input', () => {
	assert.deepEqual(
		calculatePrice({
			promptTokens: 1_000,
			cacheReadTokens: 100_000,
			cacheWriteTokens: 5_000,
			completionTokens: 10,
			pricing: sonnetCachePricing,
		}),
		{
			costMicrousd: 24_600,
			premiumRequestUnits: 0,
			components: {
				inputMicrousd: 2_000,
				outputMicrousd: 100,
				fixedMicrousd: 0,
				cacheReadMicrousd: 10_000,
				cacheWriteMicrousd: 12_500,
			},
		},
	);
	const fullInput = calculatePrice({
		promptTokens: 106_000,
		completionTokens: 10,
		pricing: sonnetCachePricing,
	});
	assert.equal(fullInput.costMicrousd, 212_100);
	assert.ok(24_600 < fullInput.costMicrousd);
});

test('a cache write reservation prices the whole prompt at the 5-minute write rate', () => {
	const reserved = calculateReservationPrice({
		promptTokens: 1_000_000,
		completionTokens: 0,
		pricing: sonnetCachePricing,
		cacheWriteEligible: true,
	});
	assert.equal(reserved.costMicrousd, 2_500_000);
	const base = calculateReservationPrice({
		promptTokens: 1_000_000,
		completionTokens: 0,
		pricing: sonnetCachePricing,
		cacheWriteEligible: false,
	});
	assert.equal(base.costMicrousd, 2_000_000);
});

test('cache reads without a read rate stay on the input rate, and a write without a write rate fails closed', () => {
	const pricing = {
		status: 'known',
		inputMicrousdPerMillionTokens: 2_000_000,
		outputMicrousdPerMillionTokens: 1,
		fixedRequestMicrousd: 0,
	};
	const folded = calculatePrice({
		promptTokens: 100,
		cacheReadTokens: 50,
		completionTokens: 0,
		pricing,
	});
	const asInput = calculatePrice({ promptTokens: 150, completionTokens: 0, pricing });
	assert.equal(folded.costMicrousd, asInput.costMicrousd);
	assert.equal(folded.components.cacheReadMicrousd, undefined);
	assert.equal(folded.components.inputMicrousd, asInput.components.inputMicrousd);
	assert.throws(() =>
		calculatePrice({
			promptTokens: 0,
			cacheWriteTokens: 1,
			completionTokens: 0,
			pricing,
		}),
	);
	assert.throws(() => calculatePrice({ promptTokens: 0, cacheReadTokens: -1, completionTokens: 0 }));
});

test('a cache read rate without a write rate prices the read and leaves the reservation on input', () => {
	const pricing = {
		status: 'known',
		inputMicrousdPerMillionTokens: 750_000,
		outputMicrousdPerMillionTokens: 3_750_000,
		cacheReadMicrousdPerMillionTokens: 75_000,
		fixedRequestMicrousd: 0,
	};
	const priced = calculatePrice({
		promptTokens: 1_000,
		cacheReadTokens: 1_000_000,
		completionTokens: 0,
		pricing,
	});
	assert.equal(priced.costMicrousd, 75_750);
	assert.equal(priced.components.cacheReadMicrousd, 75_000);
	assert.equal(priced.components.cacheWriteMicrousd, undefined);
	const reserved = calculateReservationPrice({
		promptTokens: 1_000_000,
		completionTokens: 0,
		pricing,
		cacheWriteEligible: false,
	});
	assert.equal(reserved.costMicrousd, 750_000);
});

function knownCard(extra = {}) {
	return {
		status: 'known',
		inputMicrousdPerMillionTokens: 2_000_000,
		outputMicrousdPerMillionTokens: 10_000_000,
		fixedRequestMicrousd: 7,
		...extra,
	};
}

const OPENAI_LONG = {
	longContextPromptTokenThreshold: 272_000,
	longContextThresholdInclusive: false,
	longContextInputMicrousdPerMillionTokens: 4_000_000,
	longContextOutputMicrousdPerMillionTokens: 15_000_000,
	longContextCacheReadMicrousdPerMillionTokens: 200_000,
	longContextCacheWrite5mMicrousdPerMillionTokens: 5_000_000,
};

const XAI_LONG = {
	longContextPromptTokenThreshold: 200_000,
	longContextThresholdInclusive: true,
	longContextInputMicrousdPerMillionTokens: 4_000_000,
	longContextOutputMicrousdPerMillionTokens: 12_000_000,
	longContextCacheReadMicrousdPerMillionTokens: 1_000_000,
};

const GEMINI_LONG = {
	longContextPromptTokenThreshold: 200_000,
	longContextThresholdInclusive: false,
	longContextInputMicrousdPerMillionTokens: 4_000_000,
	longContextOutputMicrousdPerMillionTokens: 18_000_000,
	longContextCacheReadMicrousdPerMillionTokens: 400_000,
};

function millionTokenSplit(pricing, promptSizeTokens) {
	return calculatePrice({
		promptTokens: 1_000_000,
		cacheReadTokens: 1_000_000,
		cacheWriteTokens: pricing.cacheWrite5mMicrousdPerMillionTokens === undefined &&
			pricing.longContextCacheWrite5mMicrousdPerMillionTokens === undefined
			? 0
			: 1_000_000,
		completionTokens: 1_000_000,
		promptSizeTokens,
		pricing,
		premiumRequestUnits: 3,
	});
}

test('a route without a threshold ignores prompt size', () => {
	const pricing = knownCard();
	const plain = calculatePrice({ promptTokens: 1_000, completionTokens: 10, pricing });
	const sized = calculatePrice({
		promptTokens: 1_000,
		completionTokens: 10,
		promptSizeTokens: 9_999_999,
		pricing,
	});
	assert.deepEqual(sized, plain);
	assert.equal(plain.costMicrousd, 2_107);
});

test('a long-context threshold requires promptSizeTokens', () => {
	const pricing = knownCard({
		cacheReadMicrousdPerMillionTokens: 100_000,
		cacheWrite5mMicrousdPerMillionTokens: 2_500_000,
		...OPENAI_LONG,
	});
	assert.throws(
		() => calculatePrice({ promptTokens: 1, completionTokens: 0, pricing }),
		TypeError,
	);
	assert.throws(
		() => calculateReservationPrice({ promptTokens: 1, completionTokens: 0, pricing }),
		TypeError,
	);
});

test('OpenAI prices 272000 on the short band and 272001 on the long band', () => {
	const pricing = knownCard({
		cacheReadMicrousdPerMillionTokens: 100_000,
		cacheWrite5mMicrousdPerMillionTokens: 2_500_000,
		...OPENAI_LONG,
	});
	const short = millionTokenSplit(pricing, 272_000);
	assert.equal(short.components.inputMicrousd, 2_000_000);
	assert.equal(short.components.outputMicrousd, 10_000_000);
	assert.equal(short.components.cacheReadMicrousd, 100_000);
	assert.equal(short.components.cacheWriteMicrousd, 2_500_000);
	assert.equal(short.components.fixedMicrousd, 7);
	assert.equal(short.premiumRequestUnits, 3);
	assert.equal(short.costMicrousd, 14_600_007);
	const long = millionTokenSplit(pricing, 272_001);
	assert.equal(long.components.inputMicrousd, 4_000_000);
	assert.equal(long.components.outputMicrousd, 15_000_000);
	assert.equal(long.components.cacheReadMicrousd, 200_000);
	assert.equal(long.components.cacheWriteMicrousd, 5_000_000);
	assert.equal(long.components.fixedMicrousd, 7);
	assert.equal(long.premiumRequestUnits, 3);
	assert.equal(long.costMicrousd, 24_200_007);
});

test('xAI prices 199999 on the short band and 200000 on the long band', () => {
	const pricing = knownCard({
		outputMicrousdPerMillionTokens: 6_000_000,
		cacheReadMicrousdPerMillionTokens: 500_000,
		...XAI_LONG,
	});
	const short = millionTokenSplit(pricing, 199_999);
	assert.equal(short.components.inputMicrousd, 2_000_000);
	assert.equal(short.components.outputMicrousd, 6_000_000);
	assert.equal(short.components.cacheReadMicrousd, 500_000);
	assert.equal(short.components.cacheWriteMicrousd, undefined);
	assert.equal(short.costMicrousd, 8_500_007);
	const long = millionTokenSplit(pricing, 200_000);
	assert.equal(long.components.inputMicrousd, 4_000_000);
	assert.equal(long.components.outputMicrousd, 12_000_000);
	assert.equal(long.components.cacheReadMicrousd, 1_000_000);
	assert.equal(long.components.cacheWriteMicrousd, undefined);
	assert.equal(long.costMicrousd, 17_000_007);
});

test('Gemini prices 200000 on the short band and 200001 on the long band', () => {
	const pricing = knownCard({
		outputMicrousdPerMillionTokens: 12_000_000,
		cacheReadMicrousdPerMillionTokens: 200_000,
		...GEMINI_LONG,
	});
	const short = millionTokenSplit(pricing, 200_000);
	assert.equal(short.components.inputMicrousd, 2_000_000);
	assert.equal(short.components.outputMicrousd, 12_000_000);
	assert.equal(short.components.cacheReadMicrousd, 200_000);
	assert.equal(short.components.cacheWriteMicrousd, undefined);
	assert.equal(short.costMicrousd, 14_200_007);
	const long = millionTokenSplit(pricing, 200_001);
	assert.equal(long.components.inputMicrousd, 4_000_000);
	assert.equal(long.components.outputMicrousd, 18_000_000);
	assert.equal(long.components.cacheReadMicrousd, 400_000);
	assert.equal(long.components.cacheWriteMicrousd, undefined);
	assert.equal(long.costMicrousd, 22_400_007);
});

test('an OpenAI cache-write reservation uses the band selected by the full prompt', () => {
	const pricing = knownCard({
		cacheReadMicrousdPerMillionTokens: 100_000,
		cacheWrite5mMicrousdPerMillionTokens: 2_500_000,
		fixedRequestMicrousd: 0,
		...OPENAI_LONG,
	});
	const longWrite = calculateReservationPrice({
		promptTokens: 272_001,
		promptSizeTokens: 272_001,
		completionTokens: 0,
		pricing,
		cacheWriteEligible: true,
	});
	assert.equal(longWrite.components.inputMicrousd, 0);
	assert.equal(longWrite.components.cacheWriteMicrousd, 1_360_005);
	assert.equal(longWrite.costMicrousd, 1_360_005);
	const shortWrite = calculateReservationPrice({
		promptTokens: 272_000,
		promptSizeTokens: 272_000,
		completionTokens: 0,
		pricing,
		cacheWriteEligible: true,
	});
	assert.equal(shortWrite.components.cacheWriteMicrousd, 680_000);
	assert.equal(shortWrite.costMicrousd, 680_000);
});

test('validatePricing rejects a partial long-context band and a mismatched cache rate', () => {
	const known = {
		status: 'known',
		inputMicrousdPerMillionTokens: 1,
		outputMicrousdPerMillionTokens: 1,
		fixedRequestMicrousd: 0,
	};
	const core = {
		longContextPromptTokenThreshold: 10,
		longContextThresholdInclusive: false,
		longContextInputMicrousdPerMillionTokens: 2,
		longContextOutputMicrousdPerMillionTokens: 2,
	};
	assert.throws(
		() => validatePricing({ ...known, longContextInputMicrousdPerMillionTokens: 2 }, 'pricing'),
		/set together/,
	);
	assert.throws(
		() =>
			validatePricing(
				{
					...known,
					longContextPromptTokenThreshold: 10,
					longContextInputMicrousdPerMillionTokens: 2,
					longContextOutputMicrousdPerMillionTokens: 2,
				},
				'pricing',
			),
		/set together/,
	);
	assert.throws(
		() => validatePricing({ ...known, ...core, longContextPromptTokenThreshold: 0 }, 'pricing'),
		/positive safe integer/,
	);
	assert.throws(
		() => validatePricing({ ...known, ...core, longContextThresholdInclusive: 'false' }, 'pricing'),
		/must be a boolean/,
	);
	assert.throws(
		() =>
			validatePricing(
				{ ...known, ...core, longContextCacheReadMicrousdPerMillionTokens: 1 },
				'pricing',
			),
		/requires its short cache rate/,
	);
	assert.throws(
		() =>
			validatePricing(
				{ ...known, ...core, cacheReadMicrousdPerMillionTokens: 1 },
				'pricing',
			),
		/required when the short card has that cache rate/,
	);
});

test('pricing rejects negative, fractional and overflowing arithmetic', () => {
	assert.throws(() => calculatePrice({ promptTokens: -1, completionTokens: 0, pricing: null }));
	assert.throws(() =>
		calculatePrice({
			promptTokens: Number.MAX_SAFE_INTEGER,
			completionTokens: 0,
			pricing: {
				status: 'known',
				inputMicrousdPerMillionTokens: Number.MAX_SAFE_INTEGER,
				outputMicrousdPerMillionTokens: 0,
				fixedRequestMicrousd: 0,
			},
		}),
	);
});
