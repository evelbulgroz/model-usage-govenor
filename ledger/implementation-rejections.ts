import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { durableReplaceSync } from '../atomic-file-state.ts';
import type { ModelUsageLedger } from './ledger.ts';

export function recordImplementationRejection(
	ledger: ModelUsageLedger, reason: 'invalid-request' | 'implementation-authority' | 'implementation-operation-conflict',
): { status: 'rejected'; reason: string; rejectionId: string } {
	const rejectionId = randomUUID();
	ledger.withState((_, now) => {
		const file = path.join(ledger.stateRoot, 'implementation-rejections.json');
		const previous: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
		if (!Array.isArray(previous) || previous.length > 128) throw new TypeError('Invalid implementation rejection journal');
		durableReplaceSync(file, `${JSON.stringify([...previous.slice(-127), { rejectionId, reason, occurredAt: now.toISOString() }])}\n`, { mode: 0o600 });
	}, { recover: false });
	return { status: 'rejected', reason, rejectionId };
}
