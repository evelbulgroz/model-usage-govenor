import { createHash } from 'node:crypto';
import type { SegmentObservation } from '../ledger/implementation-records.ts';

export const MAX_MODEL_OBSERVATION_BYTES = 65_536;
const LABEL = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const label = (value: unknown): value is string => typeof value === 'string' && LABEL.test(value);

export function observeSegmentModel(bytes: Uint8Array): SegmentObservation | undefined {
	if (!bytes.length || bytes.length > MAX_MODEL_OBSERVATION_BYTES) return;
	// Only a complete, verified response record attests an authenticated exchange.
	const lastNewline = bytes.lastIndexOf(10);
	if (lastNewline < 0) return;
	const complete = bytes.subarray(0, lastNewline + 1);
	const exchanges = new Map<number, boolean>();
	const responses = new Set<string>();
	const requests = new Set<string>();
	const models = new Set<string>();
	let unobserved = false;
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(complete);
		for (const line of text.slice(0, -1).split('\n')) {
			const entry: unknown = JSON.parse(line);
			if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
			const row = entry as Record<string, unknown>;
			const exchange = row.exchange;
			if (row.schema !== 1 || typeof exchange !== 'number' || !Number.isSafeInteger(exchange) || exchange < 1) return;
			if (row.event === 'start') {
				if (exchanges.has(exchange) || !['http-sse', 'websocket'].includes(String(row.transport))) return;
				exchanges.set(exchange, false);
				continue;
			}
			if (row.event !== 'finish' || exchanges.get(exchange) !== false) return;
			exchanges.set(exchange, true);
			if (row.status !== 'observed') {
				unobserved = true;
				continue;
			}
			if (!label(row.responseId) || !label(row.model) || (row.requestId !== null && !label(row.requestId)) ||
				responses.has(row.responseId) || (typeof row.requestId === 'string' && requests.has(row.requestId))) return;
			responses.add(row.responseId);
			if (typeof row.requestId === 'string') requests.add(row.requestId);
			models.add(row.model);
		}
	} catch {
		return;
	}
	if (responses.size === 0) return;
	const fullyObserved = !unobserved && complete.length === bytes.length && [...exchanges.values()].every(Boolean);
	const model = models.size === 1 ? models.values().next().value : undefined;
	return {
		canonicalVendor: 'openai',
		evidenceDigest: createHash('sha256').update(complete).digest('hex'),
		...(model === undefined ? {} : { model, modelCoverage: fullyObserved ? 'complete' : 'partial' }),
	};
}
