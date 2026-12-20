import { digest, type PilotModelObservation } from '../ledger/ledger-pilot-records.ts';

export const MAX_MODEL_OBSERVATION_BYTES = 65_536;
const label = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const validLabel = (value: unknown): value is string => typeof value === 'string' && label.test(value);
const exact = (row: Record<string, unknown>, keys: readonly string[]) =>
	Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));

export function readPilotModelObservation(bytes: Uint8Array): PilotModelObservation | undefined {
	if (!bytes.length || bytes.length > MAX_MODEL_OBSERVATION_BYTES || bytes.at(-1) !== 10) return;
	const exchanges = new Map<number, boolean>();
	const responseIds = new Set<string>();
	const requestIds = new Set<string>();
	let model: string | undefined;
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		for (const line of text.slice(0, -1).split('\n')) {
			const value: unknown = JSON.parse(line);
			if (!value || typeof value !== 'object' || Array.isArray(value)) return;
			const row = value as Record<string, unknown>;
			const { exchange } = row;
			if (row.schema !== 1 || typeof exchange !== 'number' || !Number.isSafeInteger(exchange) || exchange < 1) return;
			if (row.event === 'start') {
				if (!exact(row, ['schema', 'exchange', 'event', 'transport']) ||
					(row.transport !== 'http-sse' && row.transport !== 'websocket') || exchanges.has(exchange)) return;
				exchanges.set(exchange, false);
				continue;
			}
			const { responseId, requestId } = row;
			if (row.event !== 'finish' || exchanges.get(exchange) !== false || row.status !== 'observed' ||
				!exact(row, ['schema', 'exchange', 'event', 'status', 'responseId', 'requestId', 'model']) ||
				!validLabel(responseId) || !validLabel(row.model) || (requestId !== null && !validLabel(requestId)) ||
				responseIds.has(responseId) || (requestId !== null && requestIds.has(requestId)) ||
				(model !== undefined && model !== row.model)) return;
			model = row.model;
			responseIds.add(responseId);
			if (requestId !== null) requestIds.add(requestId);
			exchanges.set(exchange, true);
		}
		if (!model || Array.from({ length: exchanges.size }, (_, i) => i + 1).some(id => exchanges.get(id) !== true)) return;
		return { model, exchangeCount: exchanges.size, transcriptHash: digest(text) };
	} catch {
		return;
	}
}
