import { createHash } from 'node:crypto';
import { resolvePolicy } from './policy.ts';

export function loadPilotSmokePolicy(bytes: Uint8Array) {
	return {
		policy: resolvePolicy(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))),
		fileSha256: createHash('sha256').update(bytes).digest('hex'),
	};
}
