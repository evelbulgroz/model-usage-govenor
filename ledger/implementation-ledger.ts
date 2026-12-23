import { ModelUsageError } from '../policy/errors.ts';
import { bindingDigest, type ImplementationBindingRef, type ImplementationRunBinding, type TaskSegmentBridgeLease } from '../policy/implementation-contract.ts';
import type { ModelUsagePolicy } from '../policy/policy-validation.ts';
import type { SegmentProfile } from '../policy/segment-policy.ts';
import { apiExposure, instanceSegmentExposure } from './implementation-admission.ts';
import { emptyEnvelope } from './ledger-envelope-validation.ts';
import { segmentCharge, type RegisteredImplementation, type SegmentRecord } from './implementation-records.ts';
import type { ModelUsageLedger } from './ledger.ts';

function denied(reason: string): never {
	throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Implementation ledger denied the operation', { reason });
}

export function registerBinding(
	ledger: ModelUsageLedger, binding: ImplementationRunBinding, policy: Readonly<ModelUsagePolicy>,
	authorizedHistoryDigest?: string,
): ImplementationBindingRef {
	return ledger.withState((envelopes, now) => {
		const existing = envelopes.find(row => row.runId === binding.runId);
		const hash = bindingDigest(binding);
		if (existing?.implementation) {
			if (existing.implementation.digest !== hash) denied('implementation-binding-conflict');
			return { runId: binding.runId, digest: hash };
		}
		if (binding.deadlineAtMs <= now.getTime()) denied('implementation-registration-unavailable');
		if (existing) {
			if (existing.schemaVersion !== '1.2.0' || existing.reservations.length > 0 ||
				Object.values(existing.operations).some(op => op.state === 'active' || op.state === 'reserved')) {
				denied('implementation-history-unavailable');
			}
			if (authorizedHistoryDigest !== bindingDigest(existing)) denied('implementation-history-changed');
			if (binding.deadlineAtMs > Date.parse(existing.runDeadlineAt)) denied('implementation-deadline');
		} else if (authorizedHistoryDigest !== undefined) denied('implementation-history-changed');
		const envelope = existing ?? emptyEnvelope(binding.runId, policy, now.toISOString(), new Date(binding.deadlineAtMs).toISOString());
		envelope.schemaVersion = '1.3.0';
		envelope.implementation = { binding, digest: hash, overrun: false, segments: {}, denials: {} };
		ledger.writeEnvelope(envelope);
		return { runId: binding.runId, digest: hash };
	}, { recover: false });
}

type Admission = { status: 'admitted' | 'recorded'; row: SegmentRecord } | {
	status: 'denied'; reason: string; terminal: boolean;
};

function byId<T>(rows: Record<string, T>, id: string): T | undefined {
	return Object.hasOwn(rows, id) ? rows[id] : undefined;
}

export function admitSegment(ledger: ModelUsageLedger, params: {
	ref: ImplementationBindingRef;
	lease: TaskSegmentBridgeLease;
	inputDigest: string;
	deadlineAtMs: number;
	policy: Readonly<ModelUsagePolicy>;
	profile: Readonly<SegmentProfile> | undefined;
	capabilityDenial?: { reason: string; terminal: boolean };
}): Admission {
	const { ref, lease, inputDigest, deadlineAtMs, policy, profile, capabilityDenial } = params;
	return ledger.withState((envelopes, now) => {
		const envelope = envelopes.find(row => row.runId === ref.runId);
		const state = envelope?.implementation;
		if (!envelope || !state || state.binding.transport !== 'cli-segment' || state.digest !== ref.digest ||
			state.binding.runId !== lease.runId) denied('implementation-binding');
		const id = lease.operationId;
		if (Object.hasOwn(envelope.operations, id)) denied('implementation-operation-conflict');
		const existing = byId(state.segments, id);
		if (existing) {
			if (existing.inputDigest !== inputDigest) denied('implementation-operation-conflict');
			return { status: 'recorded', row: existing };
		}
		const previousDenial = byId(state.denials, id);
		if (previousDenial?.inputDigest !== undefined && previousDenial.inputDigest !== inputDigest) denied('implementation-operation-conflict');
		if (previousDenial?.terminal) return { status: 'denied', reason: previousDenial.reason, terminal: true };
		const clock = now.getTime();
		const run = Object.values(state.segments);
		if (run.some(row => row.lease.leaseId === lease.leaseId ||
			(row.lease.taskId === lease.taskId && row.lease.attemptId === lease.attemptId))) {
			denied('implementation-operation-conflict');
		}
		const all = envelopes.flatMap(row => Object.values(row.implementation?.segments ?? {}));
		const possible = (row: SegmentRecord) => row.usage.kind !== 'proven-no-execution';
		const active = (row: SegmentRecord) => row.closure === undefined;
		const effectiveDeadline = Math.min(deadlineAtMs, state.binding.deadlineAtMs);
		const activityMs = run.reduce((sum, row) => sum + Math.max(0, (row.endedAtMs ?? clock) - row.admittedAtMs), 0);
		let reason: string | undefined;
		let terminal = true;
		if (effectiveDeadline <= clock) reason = 'implementation-deadline';
		else if (state.binding.policyDigest !== bindingDigest(policy)) reason = 'policy-drift';
		else if (!profile?.enabled || !policy.segments || profile.routeId !== state.binding.routeId) reason = 'route-not-eligible';
		else if (capabilityDenial) ({ reason, terminal } = capabilityDenial);
		else if (state.overrun) reason = 'implementation-overrun';
		else if (run.some(active) || all.filter(active).length >= policy.segments.instanceMaxConcurrentSegments) {
			reason = 'segment-busy';
			terminal = false;
		} else if (run.filter(possible).length >= profile.runMaxSegments ||
			all.filter(possible).length >= policy.segments.instanceMaxSegments || activityMs >= profile.runMaxDurationMs) {
			reason = 'segment-quota';
		} else if (run.reduce((sum, row) => sum + segmentCharge(row), 0) + profile.reservationMicrousd >
			Math.min(profile.runMaxCostMicrousd, state.binding.costCeilingMicrousd) ||
			apiExposure(envelopes) + instanceSegmentExposure(envelopes) + profile.reservationMicrousd > policy.instance.maxCostMicrousd) {
			reason = 'implementation-ceiling';
			terminal = false;
		}
		if (reason) {
			Object.defineProperty(state.denials, id, {
				value: { inputDigest, reason, terminal, count: (previousDenial?.count ?? 0) + 1, lastAtMs: clock },
				enumerable: true, configurable: true, writable: true,
			});
			ledger.writeEnvelope(envelope);
			return { status: 'denied', reason, terminal };
		}
		if (!profile) denied('route-not-eligible');
		const row: SegmentRecord = {
			operationId: id, inputDigest, lease, admittedAtMs: clock, recoveryRequested: false,
			deadlineAtMs: Math.min(effectiveDeadline, clock + profile.maxDurationMs, clock + profile.runMaxDurationMs - activityMs),
			reservationMicrousd: profile.reservationMicrousd, usage: { kind: 'missing' },
		};
		Object.defineProperty(state.segments, id, { value: row, enumerable: true, configurable: true, writable: true });
		ledger.writeEnvelope(envelope);
		return { status: 'admitted', row };
	}, { recover: false });
}

export function mutateSegment(
	ledger: ModelUsageLedger, ref: ImplementationBindingRef, operationId: string,
	change: (row: SegmentRecord, state: RegisteredImplementation, nowMs: number) => void,
): SegmentRecord {
	return ledger.withState((envelopes, now) => {
		const envelope = envelopes.find(row => row.runId === ref.runId);
		const state = envelope?.implementation;
		const row = state && byId(state.segments, operationId);
		if (!envelope || !state || state.digest !== ref.digest || !row) denied('implementation-operation-not-found');
		change(row, state, now.getTime());
		ledger.writeEnvelope(envelope);
		return row;
	}, { recover: false });
}
