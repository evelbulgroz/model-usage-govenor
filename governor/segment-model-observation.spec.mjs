import assert from 'node:assert/strict';
import test from 'node:test';
import { observeSegmentModel } from './segment-model-observation.ts';

const start = exchange => ({ schema: 1, exchange, event: 'start', transport: 'http-sse' });
const finish = {
	schema: 1, exchange: 1, event: 'finish', status: 'observed',
	requestId: 'provider-request', responseId: 'provider-response', model: 'gpt-fixture',
};
const jsonl = (...rows) => Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''));

test('preserves verified vendor evidence when a later exchange is interrupted', () => {
	const bytes = Buffer.concat([jsonl(start(1), finish, start(2)), Buffer.from('{"schema":')]);
	const result = observeSegmentModel(bytes);
	assert.equal(result.canonicalVendor, 'openai');
	assert.equal(result.model, 'gpt-fixture');
	assert.equal(result.modelCoverage, 'partial');
	assert.equal(JSON.stringify(result).includes(finish.responseId), false);
});

test('does not infer vendor from a start record or from conflicting observations', () => {
	assert.equal(observeSegmentModel(jsonl(start(1))), undefined);
	assert.equal(observeSegmentModel(jsonl(start(1), finish, start(2), { ...finish, exchange: 2 })), undefined);
	assert.equal(observeSegmentModel(Buffer.alloc(0)), undefined);
});
