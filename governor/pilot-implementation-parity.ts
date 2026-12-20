import type { PilotAttempt } from '../ledger/ledger-pilot-records.ts';
import type { PilotScopeLedger } from '../ledger/ledger-pilot.ts';

function receipt(attempt: PilotAttempt) {
	const { operationId, inputHash, runId } = attempt.request;
	const identity = attempt.modelIdentity;
	if (!attempt.quiescenceHash || attempt.usage?.kind !== 'complete' || !identity ||
		(attempt.request.mode === 'api-call' && identity.exchangeCount !== 1)) return undefined;
	return { runId, operationId, inputHash, attemptId: attempt.attemptId,
		model: identity.model, exchangeCount: identity.exchangeCount, receiptHash: identity.bindingHash };
}

/** Reads implementation identity from the entire approved scope, not a caller-selected subset. */
export function inspectPilotImplementationParity({
	ledger, scopeId, registrationHash, apiRunId, codexRunId,
}: {
	ledger: Pick<PilotScopeLedger, 'inspect'>;
	scopeId: string;
	registrationHash: string;
	apiRunId: string;
	codexRunId: string;
}) {
	const scope = ledger.inspect(scopeId);
	const members = scope.registration.members.filter(member => member.phase === 'implementation');
	if (scope.registrationHash !== registrationHash || !apiRunId || !codexRunId || apiRunId === codexRunId ||
		members.length !== 2 || !members.some(member => member.runId === apiRunId && member.mode === 'api-call') ||
		!members.some(member => member.runId === codexRunId && member.mode === 'cli-segment')) {
		return { status: 'incomplete', reason: 'implementation-scope' } as const;
	}
	if (scope.blockedByOverrun || scope.accounting.reservedMicrousd !== 0n || scope.accounting.heldMicrousd !== 0n) {
		return { status: 'incomplete', reason: 'implementation-accounting' } as const;
	}
	const attempts = scope.attempts.filter(({ request }) => request.phase === 'implementation');
	const api: NonNullable<ReturnType<typeof receipt>>[] = [];
	const codex: NonNullable<ReturnType<typeof receipt>>[] = [];
	for (const attempt of attempts) {
		const row = receipt(attempt);
		if (!row) return { status: 'incomplete', reason: 'implementation-identity' } as const;
		(attempt.request.runId === apiRunId ? api : codex).push(row);
	}
	if (!api.length || !codex.length) return { status: 'incomplete', reason: 'implementation-attempts' } as const;
	const models = new Set([...api, ...codex].map(row => row.model));
	return { status: models.size === 1 ? 'match' : 'mismatch', scopeId, registrationHash, api, codex } as const;
}
