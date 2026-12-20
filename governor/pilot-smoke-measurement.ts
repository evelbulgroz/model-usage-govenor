import { digest } from '../ledger/ledger-pilot-records.ts';
import { ModelUsageError } from '../policy/errors.ts';
import { effectiveProfile, normalizedOperationInput, operationInputHash } from '../policy/policy.ts';
import { loadPilotSmokePolicy } from '../policy/pilot-smoke-policy.ts';
import { reservationChargeForRoute } from './governor-reservation.ts';
import { validateSchemaDefinition } from './structured-output-schema.ts';

/** Measures the smoke API request against committed bytes only, without opening a ledger. */
export function measurePilotSmokeApi(policyBytes: Uint8Array, requestInput: unknown, routeId: string) {
	const { policy, fileSha256: policyFileSha256 } = loadPilotSmokePolicy(policyBytes);
	const request = normalizedOperationInput(requestInput);
	validateSchemaDefinition(request.structuredOutputSchema);
	const profile = effectiveProfile(policy, request);
	const route = policy.routes.find(candidate => candidate.id === routeId);
	if (request.attribution.phase !== 'smoke' || !route?.enabled || !route.metered ||
		!policy.profiles[request.profile]?.routeIds.includes(routeId)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Smoke measurement requires an eligible metered API route');
	}
	const charge = reservationChargeForRoute(request, profile, route).reservationCharge.costMicrousd;
	if (typeof charge !== 'number' || !Number.isSafeInteger(charge) || charge < 0) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Smoke API route has no priced reservation');
	}
	return { policyFileSha256, effectivePolicyHash: digest(policy), apiInputHash: operationInputHash(request),
		apiReserve: Math.max(1, charge), route };
}
