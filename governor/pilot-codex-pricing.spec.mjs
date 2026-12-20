import assert from 'node:assert/strict';
import test from 'node:test';
import { estimatePilotCodexTurn } from './pilot-codex-pricing.ts';

const pricing = {
	status: 'known', inputMicrousdPerMillionTokens: 2_000_000, outputMicrousdPerMillionTokens: 10_000_000,
	cacheReadMicrousdPerMillionTokens: 100_000, cacheWrite5mMicrousdPerMillionTokens: 2_500_000,
	longContextPromptTokenThreshold: 272_000, longContextThresholdInclusive: false,
	longContextInputMicrousdPerMillionTokens: 4_000_000, longContextOutputMicrousdPerMillionTokens: 15_000_000,
	longContextCacheReadMicrousdPerMillionTokens: 200_000, longContextCacheWrite5mMicrousdPerMillionTokens: 5_000_000,
};
const usage = { inputTokens: 150_000, cachedInputTokens: 100_000, cacheWriteInputTokens: 0, outputTokens: 100 };

test('discounts cached tokens and uses base rates when no exchange can cross the threshold', () => {
	assert.equal(estimatePilotCodexTurn(usage, pricing), 111_000);
});

test('uses conservative component rates when individual exchange sizes are unknown', () => {
	assert.equal(estimatePilotCodexTurn({
		inputTokens: 300_000, cachedInputTokens: 200_000, cacheWriteInputTokens: 0, outputTokens: 200,
	}, pricing), 443_000);
	assert.equal(estimatePilotCodexTurn({ ...usage, cacheWriteInputTokens: null }, pricing), 221_500);
});

test('does not infer aggregate request fees without an exchange count', () => {
	assert.equal(estimatePilotCodexTurn(usage, { ...pricing, fixedRequestMicrousd: 10 }), undefined);
	assert.equal(estimatePilotCodexTurn(usage, { status: 'unknown' }), undefined);
});
