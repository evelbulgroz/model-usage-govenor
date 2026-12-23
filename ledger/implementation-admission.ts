import { ModelUsageError } from '../policy/errors.ts';
import type { NormalizedOperationRequest } from '../policy/operation-request.ts';
import { bindingDigest } from '../policy/implementation-contract.ts';
import type { ModelUsagePolicy } from '../policy/policy-validation.ts';
import type { LedgerEnvelope } from './ledger-attempt-validation.ts';
import { segmentCharge } from './implementation-records.ts';

export function instanceSegmentExposure(envelopes: readonly LedgerEnvelope[]): number {
	return envelopes.reduce((sum, envelope) =>
		sum + Object.values(envelope.implementation?.segments ?? {}).reduce((cost, row) => cost + segmentCharge(row), 0), 0);
}

export function apiExposure(envelopes: readonly LedgerEnvelope[], profile?: string): number {
	let exposure = 0;
	for (const { attempts, reservations } of envelopes) {
		for (const record of [...attempts, ...reservations]) {
			if (profile !== undefined && record.profile !== profile) continue;
			if (typeof record.charge.costMicrousd === 'number') exposure += record.charge.costMicrousd;
			else if (profile !== undefined) return Infinity;
		}
	}
	return exposure;
}

export function assertApiImplementation(
	envelope: LedgerEnvelope | undefined,
	request: NormalizedOperationRequest,
	policy: Readonly<ModelUsagePolicy>,
	authorized: boolean,
	nowMs: number,
	exposure = 0,
): void {
	const state = envelope?.implementation;
	if (!state && !request.implementationBindingRef) return;
	const { binding } = state ?? {};
	if (state && (Object.hasOwn(state.segments, request.operationId) || Object.hasOwn(state.denials, request.operationId))) {
		throw new ModelUsageError('ERR_OPERATION_ID_REUSED', 'Operation ID already belongs to a task segment',
			{ runId: request.runId, operationId: request.operationId });
	}
	const reason = !state || !binding || !authorized || request.consumer !== binding.consumer
		? 'implementation-authority'
		: binding.criticProfiles.includes(request.profile) && !request.implementationBindingRef ? null
			: request.implementationBindingRef?.digest !== state.digest ||
				request.profile !== binding.profile || binding.transport !== 'api-call' ||
				request.routingConstraints.exactRouteId !== binding.routeId ||
				binding.policyDigest !== bindingDigest(policy)
				? 'implementation-binding'
				: !request.implementationAttempt || request.implementationAttempt.deadlineAtMs > binding.deadlineAtMs ||
					request.implementationAttempt.deadlineAtMs <= nowMs
					? 'implementation-deadline'
					: state.overrun ? 'implementation-overrun' : null;
	const metadata = { runId: request.runId, operationId: request.operationId, routeId: request.routingConstraints.exactRouteId };
	if (reason) throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'API operation does not match registered implementation authority', { ...metadata, reason });
	if (envelope && binding && request.implementationBindingRef &&
		apiExposure([envelope], binding.profile) + exposure > binding.costCeilingMicrousd) {
		throw new ModelUsageError('ERR_COST_BUDGET_EXCEEDED', 'Registered implementation cost ceiling exceeded', {
			...metadata, reason: 'implementation-ceiling', limit: binding.costCeilingMicrousd,
		});
	}
}
