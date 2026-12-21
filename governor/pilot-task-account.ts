import type { PilotAttempt } from '../ledger/ledger-pilot-records.ts';

type BoundOperation = Pick<PilotAttempt['request'], 'runId' | 'operationId'>;
type CredentialSource = 'api-authorization-header' | 'codex-isolated-process-key';

/** Owned by one freshly bound launcher; a ledger row alone cannot assert credential use. */
export function trackPilotTaskAccounts(inspect: () => readonly PilotAttempt[]) {
	const records = new Map<string, { bindingHash: string; source: CredentialSource }>();
	const key = ({ runId, operationId }: BoundOperation) => `${runId}\0${operationId}`;
	const identity = (operation: BoundOperation, source: CredentialSource, attemptId?: string) => {
		const mode = source === 'api-authorization-header' ? 'api-call' : 'cli-segment';
		const matches = inspect().filter(row => key(row.request) === key(operation));
		const [row] = matches;
		if (matches.length !== 1 || !row || row.request.phase !== 'implementation' || row.request.mode !== mode ||
			row.launch?.kind !== mode || (mode === 'cli-segment' && !row.process) ||
			(attemptId !== undefined && row.attemptId !== attemptId) || !row.quiescenceHash || row.usage?.kind !== 'complete' ||
			row.usage.estimatedMicrousd > row.request.estimatedMicrousd || !row.modelIdentity) return;
		return row.modelIdentity;
	};
	return {
		record(operation: BoundOperation, source: CredentialSource, attemptId?: string) {
			try {
				const observed = identity(operation, source, attemptId);
				if (observed) records.set(key(operation), { bindingHash: observed.bindingHash, source });
			} catch {
				// Account evidence must not change a settled operation's outcome.
			}
		},
		read(operation: BoundOperation) {
			const recorded = records.get(key(operation));
			if (!recorded) return;
			const observed = identity(operation, recorded.source);
			if (observed?.bindingHash === recorded.bindingHash) return {
				modelId: observed.model, observationBindingHash: observed.bindingHash,
				accountMode: 'process-api-key' as const, credentialSource: recorded.source, revision: null,
			};
		},
	};
}
