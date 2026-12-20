import { ModelUsageLedger, type LedgerCharge } from '../ledger/ledger.ts';
import { digest, type PilotRequest } from '../ledger/ledger-pilot-records.ts';
import { ModelUsageError } from '../policy/errors.ts';
import type { NormalizedOperationRequest } from '../policy/operation-request.ts';
import type { PolicyRoute } from '../policy/policy-route-catalog.ts';
import type { ModelUsagePolicy } from '../policy/policy-validation.ts';

export interface PilotApiBinding {
	readonly scopeId: string;
	readonly registrationHash: string;
	readonly routeId: string;
}

export function pilotApiContext(
	request: NormalizedOperationRequest, policy: Readonly<ModelUsagePolicy>,
	ledger: ModelUsageLedger, binding?: PilotApiBinding, policyFileSha256?: string,
) {
	const pilot = ModelUsageLedger.forPilot({ stateRoot: ledger.stateRoot, now: ledger.now });
	const scope = pilot.scopeForRun(request.runId);
	if (!scope && binding === undefined && request.attribution.phase !== 'smoke') return null;
	if (!scope || !binding || binding.scopeId !== scope.scopeId || binding.registrationHash !== digest(scope) ||
		scope.policyHash !== digest(policy) || scope.deadlineAtMs === undefined ||
		!request.attribution.phase || !scope.members.some((member) =>
			member.mode === 'api-call' && member.runId === request.runId && member.phase === request.attribution.phase &&
			member.profile === request.profile && member.routeId === binding.routeId)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot API scope, effective policy, deadline or route binding does not match');
	}
	if (request.attribution.phase === 'smoke' &&
		(!scope.smokeOperations || !policyFileSha256 || scope.smokePolicyFileSha256 !== policyFileSha256)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Smoke API dispatch requires exact operation and policy file bindings');
	}
	return {
		pilot,
		scopeId: scope.scopeId,
		deadlineAtMs: scope.deadlineAtMs,
		phase: request.attribution.phase,
		routeId: binding.routeId,
		registrationHash: binding.registrationHash,
	};
}

export type PilotApiContext = NonNullable<ReturnType<typeof pilotApiContext>>;

export function pinnedPilotRoute(routes: readonly Readonly<PolicyRoute>[], context: PilotApiContext): Readonly<PolicyRoute> {
	const route = routes.find(({ id }) => id === context.routeId);
	if (!route?.metered) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pinned metered pilot route is not eligible under ordinary policy');
	}
	return route;
}

export function pilotApiRequest(
	context: PilotApiContext, request: NormalizedOperationRequest, inputHash: string, charge: LedgerCharge,
): PilotRequest {
	if (typeof charge.costMicrousd !== 'number' || !Number.isSafeInteger(charge.costMicrousd)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot API route has no priced reservation');
	}
	return {
		mode: 'api-call', runId: request.runId, profile: request.profile, operationId: request.operationId,
		inputHash, registrationHash: context.registrationHash, phase: context.phase, routeId: context.routeId,
		deadlineAtMs: context.deadlineAtMs, estimatedMicrousd: Math.max(1, charge.costMicrousd),
	};
}
