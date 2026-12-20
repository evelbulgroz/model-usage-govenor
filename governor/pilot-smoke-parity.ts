import type { PilotAttempt } from '../ledger/ledger-pilot-records.ts';
import type { PilotScopeLedger } from '../ledger/ledger-pilot.ts';

interface ExpectedAttempt {
	readonly runId: string;
	readonly operationId: string;
	readonly attemptId: string;
	readonly inputHash: string;
}

function observation(attempt: PilotAttempt) {
	const { runId, operationId, inputHash } = attempt.request;
	return attempt.modelIdentity && { runId, operationId, inputHash, attemptId: attempt.attemptId, ...attempt.modelIdentity };
}

/** Reads observed identity only. It does not certify probe success or authorize another operation. */
export function inspectPilotSmokeParity({
	ledger, scopeId, registrationHash, api, codex,
}: {
	ledger: Pick<PilotScopeLedger, 'inspect'>;
	scopeId: string;
	registrationHash: string;
	api: ExpectedAttempt;
	codex: ExpectedAttempt;
}) {
	const scope = ledger.inspect(scopeId);
	const members = scope.registration.members;
	if (scope.registrationHash !== registrationHash || members.length !== 2 || api.runId === codex.runId ||
		!members.some(member => member.phase === 'smoke' && member.mode === 'api-call' && member.runId === api.runId) ||
		!members.some(member => member.phase === 'smoke' && member.mode === 'cli-segment' && member.runId === codex.runId)) {
		return { status: 'incomplete', reason: 'smoke-scope' } as const;
	}
	const find = (expected: ExpectedAttempt, mode: 'api-call' | 'cli-segment') => scope.attempts.find(attempt =>
		attempt.attemptId === expected.attemptId && attempt.request.runId === expected.runId &&
		attempt.request.operationId === expected.operationId && attempt.request.inputHash === expected.inputHash &&
		attempt.request.phase === 'smoke' && attempt.request.mode === mode);
	const apiAttempt = find(api, 'api-call');
	const codexAttempt = find(codex, 'cli-segment');
	if (scope.attempts.length !== 2 || !apiAttempt || !codexAttempt) {
		return { status: 'incomplete', reason: 'smoke-attempts' } as const;
	}
	if (scope.blockedByOverrun || scope.accounting.reservedMicrousd !== 0n || scope.accounting.heldMicrousd !== 0n) {
		return { status: 'incomplete', reason: 'smoke-accounting' } as const;
	}
	const apiObservation = observation(apiAttempt);
	const codexObservation = observation(codexAttempt);
	if (!apiObservation || !codexObservation) {
		return { status: 'incomplete', reason: 'smoke-identity' } as const;
	}
	if (apiObservation.exchangeCount !== 1 || codexObservation.exchangeCount !== 1) {
		return { status: 'incomplete', reason: 'smoke-exchanges' } as const;
	}
	return {
		status: apiObservation.model === codexObservation.model ? 'match' : 'mismatch',
		scopeId, registrationHash, api: apiObservation, codex: codexObservation,
	} as const;
}
