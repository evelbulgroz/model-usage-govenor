import assert from 'node:assert/strict';
import test from 'node:test';
import { readPilotModelObservation } from './pilot-model-observation.ts';

const start = exchange => ({ schema: 1, exchange, event: 'start', transport: 'http-sse' });
const finish = (exchange, override = {}) => ({
	schema: 1, exchange, event: 'finish', status: 'observed', model: 'observed-model',
	responseId: `resp_${exchange}`, requestId: `req_${exchange}`, ...override,
});
const bytes = (...rows) => Buffer.from(`${rows.map(row => JSON.stringify(row)).join('\n')}\n`);

test('reads observations only when every exchange has a separate provider correlator and the same model', () => {
	const read = readPilotModelObservation(bytes(start(1), finish(1), start(2), finish(2, { requestId: null })));
	assert.equal(read.model, 'observed-model');
	assert.equal(read.exchangeCount, 2);
	assert.match(read.transcriptHash, /^[a-f0-9]{64}$/u);
	assert.equal(readPilotModelObservation(bytes(start(1), finish(1), start(2), finish(2, { model: 'other' }))), undefined);
	assert.equal(readPilotModelObservation(bytes(start(1), finish(1), start(2), finish(2, { responseId: 'resp_1' }))), undefined);
	assert.equal(readPilotModelObservation(bytes(start(1), finish(1), start(2), finish(2, { requestId: 'req_1' }))), undefined);
});

test('rejects empty, missing, oversized, malformed or unfinished observation artifacts', () => {
	for (const artifact of [
		Buffer.alloc(0), Buffer.alloc(65_537, 10), Buffer.from([255, 10]),
		Buffer.from('{}'), Buffer.from('{\n'), bytes(start(1), finish(1), start(2)),
		bytes(start(2), finish(2)), bytes(start(1), finish(1, { model: null })),
		bytes(start(1), finish(1, { status: 'model-unavailable', model: null })),
		bytes(start(1), finish(1, { status: 'incomplete' })),
		bytes(start(1), finish(1, { prompt: 'unexpected field' })),
	]) {
		assert.equal(readPilotModelObservation(artifact), undefined);
	}
});
