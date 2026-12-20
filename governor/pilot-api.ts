import { randomUUID } from 'node:crypto';
import type { AdapterResult, ModelAdapter } from '../adapters/adapter-contract.ts';
import { assembleReconciledCharge } from '../ledger/ledger-budget.ts';
import { digest, type PilotUsage } from '../ledger/ledger-pilot-records.ts';
import { ModelUsageError } from '../policy/errors.ts';
import { ProviderCircuitBreaker } from './circuit-breaker.ts';
import { dispatchAttempt, linkedAttemptSignal, terminalErrorFor } from './governor-attempt.ts';
import { governorResult } from './governor-result.ts';
import { type beginGovernedRequest, reservationChargeForRoute, resolveRoutesForReservation } from './governor-reservation.ts';
import { type PilotApiContext, pilotApiRequest, pinnedPilotRoute } from './pilot-api-binding.ts';
import { matchesSchema } from './structured-output-schema.ts';

export async function executePilotApi(
	prepared: ReturnType<typeof beginGovernedRequest>,
	context: PilotApiContext,
	options: {
		adapters: ReadonlyMap<string, ModelAdapter>;
		circuitBreaker: ProviderCircuitBreaker;
		signal?: AbortSignal;
	},
) {
	const { request, policy, profile, inputHash, now, ledger } = prepared;
	const selection = resolveRoutesForReservation(request, policy, profile, ledger);
	const route = pinnedPilotRoute(selection.routes, context);
	const adapter = options.adapters.get(route.id);
	if (!adapter || adapter.routeId !== route.id || !options.circuitBreaker.isProviderAvailable(route.provider, now().getTime())) {
		throw new ModelUsageError('ERR_ALL_ALLOWED_ROUTES_EXHAUSTED', 'Pinned pilot adapter is not available');
	}
	if (options.signal?.aborted) throw terminalErrorFor({ outcome: 'cancelled' }, request, route);
	const { estimate, completionTokens, reservationCharge } = reservationChargeForRoute(request, profile, route);
	const admission = pilotApiRequest(context, request, inputHash, reservationCharge);
	const lease = context.pilot.reserve(context.scopeId, admission);
	if ('status' in lease) {
		throw new ModelUsageError('ERR_OPERATION_IN_PROGRESS', 'Pilot operations cannot be relaunched or replayed');
	}
	const abandon = () => context.pilot.abandonUnlaunched(context.scopeId, lease.attemptId,
		digest({ reason: 'pilot-api-dispatch-not-started', inputHash, attemptId: lease.attemptId }));
	const reserveOrdinary = () => ledger.reserveAttempt({
		policy, profile, route, request, inputHash, ownerToken: randomUUID(), reservation: reservationCharge,
		estimator: estimate.estimator, retryIndex: 0, failoverIndex: 0,
		attemptTimeoutMs: Math.min(route.limits.attemptTimeoutMs, profile.limits.operationTimeoutMs),
		effectiveStrategy: selection.effectiveStrategy,
		counterfactualTier2CostMicrousd: selection.counterfactualTier2CostMicrousd,
		pilot: { scopeId: context.scopeId, lease },
	});
	let ordinary: ReturnType<typeof reserveOrdinary>;
	try {
		ordinary = reserveOrdinary();
	} catch (error) {
		abandon();
		throw error;
	}
	const { reservation, operationDeadlineAt, runDeadlineAt } = ordinary;
	if (!reservation || !operationDeadlineAt || !runDeadlineAt) {
		abandon();
		throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Pilot API requires a fresh ordinary reservation');
	}
	const started = now();
	const timeoutMs = Math.min(context.deadlineAtMs, Date.parse(reservation.deadlineAt),
		Date.parse(operationDeadlineAt), Date.parse(runDeadlineAt)) - started.getTime();
	const reconcile = (result: AdapterResult) => ledger.recordAttemptAndReconcile({
		runId: request.runId, operationId: request.operationId, reservationId: reservation.id, result, route,
		terminal: result.status,
		...(result.status === 'succeeded' ? { output: result.output } : { failure: terminalErrorFor(result, request, route) }),
		startedAt: started.toISOString(), completedAt: now().toISOString(),
	});
	let launchHash: string;
	try {
		if (timeoutMs <= 0) throw terminalErrorFor({ outcome: 'timeout' }, request, route);
		launchHash = context.pilot.beginLaunch(context.scopeId, lease, { kind: 'api-call' });
	} catch (error) {
		reconcile({ status: 'failed', outcome: 'timeout', executionProvenFalse: true });
		abandon();
		throw error;
	}
	const remainingMs = timeoutMs - (now().getTime() - started.getTime());
	const signal = remainingMs > 0 ? options.signal : AbortSignal.abort(new DOMException('Pilot API deadline elapsed', 'TimeoutError'));
	const linked = linkedAttemptSignal(signal, Math.max(1, remainingMs));
	let result = await dispatchAttempt({ adapter, request, reserved: { reservation }, completionTokens, linked });
	if (result.status === 'succeeded' && !matchesSchema(result.output, request.structuredOutputSchema)) {
		result = {
			status: 'failed', outcome: 'malformed_output', usage: result.usage,
			providerRequestId: result.providerRequestId, providerModelVersion: result.providerModelVersion,
		};
	}
	let reconciled = false;
	const settleScope = () => {
		const proof = digest({ launchHash, inputHash, attemptId: lease.attemptId, status: result.status,
			outcome: result.status === 'failed' ? result.outcome : undefined });
		const executionProvenFalse = result.status === 'failed' && result.executionProvenFalse === true;
		if (!executionProvenFalse && result.status === 'failed' && ['timeout', 'cancelled', 'transport'].includes(result.outcome)) {
			// A local abort or network failure is not proof that the provider stopped.
			context.pilot.recordUsage(context.scopeId, lease, { kind: 'missing' });
			return;
		}
		const { charge, usageSource } = assembleReconciledCharge({ result, reservation, route });
		const usage: PilotUsage = executionProvenFalse ? { kind: 'proven-no-execution', evidenceHash: proof }
			: usageSource === 'provider' && typeof charge.costMicrousd === 'number'
				? { kind: 'complete', estimatedMicrousd: charge.costMicrousd }
				: { kind: 'missing' };
		const { providerModelVersion: model, providerRequestId } = result;
		// In a smoke scope, a receipt also gates admission of the second arm.
		const identity = reconciled && (context.phase !== 'smoke' || result.status === 'succeeded') && usage.kind === 'complete' &&
			usage.estimatedMicrousd <= admission.estimatedMicrousd && model && providerRequestId ? {
				model, exchangeCount: 1,
				transcriptHash: digest({ kind: 'pilot-api-response-v1', model, providerRequestId }),
			} : undefined;
		context.pilot.settleQuiescent(context.scopeId, lease, launchHash, proof, usage, identity);
	};
	if (result.status === 'succeeded') options.circuitBreaker.recordProviderSuccess(route.provider);
	else if (result.outcome === 'quota' || policy.retryableOutcomes.includes(result.outcome)) {
		options.circuitBreaker.recordProviderFailure(route.provider, result.outcome, now().getTime(), result.retryAfterMs ?? null);
	}
	try {
		const recorded = reconcile(result);
		reconciled = true;
		if (result.status === 'failed') throw terminalErrorFor(result, request, route);
		return governorResult(request, recorded.operation, recorded.summary, profile, false, now());
	} finally {
		settleScope();
	}
}
