import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ModelUsageError } from '../policy/errors.ts';
import { canonicalJson, validateRunId } from '../policy/operation-request.ts';
import {
	active, bindPilotModelIdentity, digest, envelope, hash, launch, matchesSmokeOperation, memberOf, natural, processIdentity, registration, request, usage,
	type PilotAttempt, type PilotEnvelope, type PilotLaunchIdentity, type PilotProcessIdentity,
	type PilotModelObservation, type PilotRegistration, type PilotRequest, type PilotUsage,
} from './ledger-pilot-records.ts';

export type PilotAdmission =
	| { readonly status: 'available' }
	| { readonly status: 'existing'; readonly active: boolean; readonly attemptId: string };

export interface PilotLease {
	readonly attemptId: string;
	readonly ownerToken: string;
}

export interface PilotApiLeaseProof {
	readonly scopeId: string;
	readonly lease: PilotLease;
}

interface PilotStorage {
	readonly stateRoot: string;
	now(): Date;
	lock<T>(work: () => T): T;
	replace(file: string, value: string): void;
}

function accounting(scope: PilotEnvelope, phase?: Pick<PilotRequest, 'runId' | 'phase'>) {
	let reservedMicrousd = 0n;
	let heldMicrousd = 0n;
	let estimatedMicrousd = 0n;
	for (const attempt of scope.attempts) {
		if (phase && (attempt.request.runId !== phase.runId || attempt.request.phase !== phase.phase)) continue;
		const observed = attempt.usage;
		const reserved = attempt.request.estimatedMicrousd;
		if (observed?.kind === 'proven-no-execution') continue;
		if (!attempt.launch) reservedMicrousd += BigInt(reserved);
		else if (observed?.kind === 'complete' && attempt.quiescenceHash) {
			estimatedMicrousd += BigInt(observed.estimatedMicrousd);
		} else {
			const seen = observed && 'estimatedMicrousd' in observed ? observed.estimatedMicrousd : 0;
			heldMicrousd += BigInt(Math.max(reserved, seen));
		}
	}
	return {
		reservedMicrousd, heldMicrousd, estimatedMicrousd,
		committedMicrousd: reservedMicrousd + heldMicrousd + estimatedMicrousd,
		blockedByOverrun: scope.blockedByOverrun,
	};
}

function admit(scope: PilotEnvelope, input: PilotRequest, nowMs: number): PilotAdmission {
	if (
		input.registrationHash !== scope.registrationHash ||
		!matchesSmokeOperation(scope.registration, input) ||
		!scope.registration.members.some((approved) => digest(approved) === digest(memberOf(input))) ||
		(scope.registration.deadlineAtMs !== undefined && input.deadlineAtMs > scope.registration.deadlineAtMs)
	) throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot registration or membership mismatch');
	const existing = scope.attempts.find((row) =>
		row.request.runId === input.runId && row.request.operationId === input.operationId);
	if (existing) {
		if (digest(existing.request) !== digest(input)) {
			throw new ModelUsageError('ERR_OPERATION_ID_REUSED', 'Pilot operation binding changed');
		}
		return { status: 'existing', active: active(existing), attemptId: existing.attemptId };
	}
	if (input.deadlineAtMs <= nowMs) throw new ModelUsageError('ERR_OPERATION_TIMEOUT', 'Pilot deadline elapsed');
	if (scope.attempts.some(active)) throw new ModelUsageError('ERR_CONCURRENCY_LIMIT', 'Pilot operation still active');
	const first = scope.attempts[0];
	if (scope.registration.smokeOperations && input.mode === 'cli-segment' &&
		(first?.request.mode !== 'api-call' || first.modelIdentity?.exchangeCount !== 1)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Codex smoke requires settled API identity evidence');
	}
	if (
		scope.blockedByOverrun ||
		accounting(scope).committedMicrousd + BigInt(input.estimatedMicrousd) > BigInt(scope.registration.ceilingMicrousd)
	) throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot scope allowance exhausted or blocked');
	const phase = scope.registration.phaseCeilings?.find(row => row.runId === input.runId && row.phase === input.phase);
	if (phase && accounting(scope, phase).committedMicrousd + BigInt(input.estimatedMicrousd) > BigInt(phase.ceilingMicrousd)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot run phase allowance exhausted');
	}
	return { status: 'available' };
}

function settle(scope: PilotEnvelope, row: PilotAttempt, normalized: PilotUsage): void {
	const old = row.usage;
	if (old && digest(old) === digest(normalized)) return;
	if (
		(!row.launch && normalized.kind !== 'proven-no-execution') ||
		(normalized.kind === 'proven-no-execution' && (old || row.process || (row.launch && !row.quiescenceHash))) ||
		old?.kind === 'complete' || old?.kind === 'proven-no-execution' ||
		(old?.kind === 'partial' &&
			(!('estimatedMicrousd' in normalized) || normalized.estimatedMicrousd < old.estimatedMicrousd))
	) throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Invalid pilot usage transition');
	row.usage = normalized;
	if ('estimatedMicrousd' in normalized && normalized.estimatedMicrousd > row.request.estimatedMicrousd) {
		scope.blockedByOverrun = true;
	}
}

function markQuiescent(row: PilotAttempt, launchHash: string, evidenceHash: string, now: () => Date): void {
	const proof = hash(evidenceHash);
	if (!row.launch || digest(row.launch) !== hash(launchHash) || (row.quiescenceHash && row.quiescenceHash !== proof)) {
		throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Pilot quiescence evidence binding mismatch');
	}
	if (!row.quiescenceHash && row.timing) {
		// A clock fault must not prevent recording process containment or settling usage.
		try {
			const finishedAtMs = natural(now().getTime());
			if (finishedAtMs >= row.timing.startedAtMs) row.timing = { ...row.timing, finishedAtMs };
		} catch { /* Leave finish time unavailable. */ }
	}
	row.quiescenceHash = proof;
}

/** Internal store for a pilot scope; ordinary API run envelopes are unchanged. */
export class PilotScopeLedger {
	readonly #storage: PilotStorage;
	readonly #root: string;

	constructor(storage: PilotStorage) {
		this.#storage = storage;
		this.#root = path.join(storage.stateRoot, 'pilot-scopes');
	}

	#file(scopeId: string): string {
		return path.join(this.#root, `${validateRunId(scopeId)}.json`);
	}

	#load(scopeId: string): PilotEnvelope | undefined {
		try {
			return envelope(JSON.parse(fs.readFileSync(this.#file(scopeId), 'utf8')), scopeId);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
			throw error;
		}
	}

	#required(scopeId: string): PilotEnvelope {
		const data = this.#load(scopeId);
		if (!data) throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot scope is not registered');
		return data;
	}

	#write(scope: PilotEnvelope): void {
		const normalized = envelope(scope, scope.registration.scopeId);
		this.#storage.replace(this.#file(normalized.registration.scopeId), `${canonicalJson(normalized)}\n`);
	}

	#lock<T>(work: () => T): T {
		return this.#storage.lock(() => {
			fs.mkdirSync(this.#root, { recursive: true, mode: 0o700 });
			return work();
		});
	}

	#update<T>(scopeId: string, work: (scope: PilotEnvelope) => T): T {
		return this.#lock(() => {
			const scope = this.#required(scopeId);
			const result = work(scope);
			this.#write(scope);
			return result;
		});
	}

	#attempt(scope: PilotEnvelope, attemptId: string): PilotAttempt {
		const row = scope.attempts.find((candidate) => candidate.attemptId === attemptId);
		if (!row) throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Unknown pilot attempt');
		return row;
	}

	#owned(scope: PilotEnvelope, lease: PilotLease): PilotAttempt {
		const row = this.#attempt(scope, lease.attemptId);
		if (row.recoveryStarted || typeof lease.ownerToken !== 'string' || row.ownerHash !== digest(lease.ownerToken)) {
			throw new ModelUsageError('ERR_OPERATION_IN_PROGRESS', 'Pilot lease is not owned by caller');
		}
		return row;
	}

	register(approved: PilotRegistration, { requireFresh = false } = {}): string {
		const grant = registration(approved);
		const registrationHash = digest(grant);
		return this.#lock(() => {
			const existing = this.#load(grant.scopeId);
			if (existing) {
				if (requireFresh) {
					throw new ModelUsageError('ERR_OPERATION_IN_PROGRESS', 'Pilot scope has already been claimed');
				}
				if (existing.registrationHash !== registrationHash) {
					throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot registration is immutable');
				}
				return registrationHash;
			}
			const runs = new Set(grant.members.map((row) => row.runId));
			if ([...runs].some((id) => fs.existsSync(path.join(this.#storage.stateRoot, 'runs', `${id}.json`)))) {
				throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot members require fresh run ledgers');
			}
			for (const file of fs.readdirSync(this.#root, { withFileTypes: true })) {
				if (!file.isFile() || !file.name.endsWith('.json')) continue;
				const other = this.#required(file.name.slice(0, -5));
				if (other.registration.members.some((row) => runs.has(row.runId))) {
					throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Run already belongs to a pilot scope');
				}
			}
			this.#write({
				schemaVersion: '1.0.0', registration: grant, registrationHash, blockedByOverrun: false, attempts: [],
			});
			return registrationHash;
		});
	}

	scopeForRun(runId: string): PilotRegistration | undefined {
		if (!fs.existsSync(this.#root)) return undefined;
		for (const entry of fs.readdirSync(this.#root, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith('.json')) {
				const { registration: grant } = this.#required(entry.name.slice(0, -5));
				if (grant.members.some((member) => member.runId === runId)) return grant;
			}
		}
		return undefined;
	}

	assertApiLease(runId: string, operationId: string, inputHash: string, proof?: PilotApiLeaseProof): void {
		const grant = this.scopeForRun(runId);
		if (!grant && !proof) return;
		if (!grant || proof?.scopeId !== grant.scopeId) {
			throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Registered pilot run requires a shared API reservation');
		}
		const row = this.#owned(this.#required(proof.scopeId), proof.lease);
		if (row.request.mode !== 'api-call' || row.request.runId !== runId || row.request.operationId !== operationId ||
			row.request.inputHash !== inputHash || row.launch || !active(row)) {
			throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Pilot API reservation does not match the operation');
		}
	}

	assess(scopeId: string, input: PilotRequest): PilotAdmission {
		return admit(this.#required(scopeId), request(input), natural(this.#storage.now().getTime()));
	}

	reserve(scopeId: string, input: PilotRequest): PilotLease | Extract<PilotAdmission, { status: 'existing' }> {
		const normalized = request(input);
		return this.#update(scopeId, (scope) => {
			const admission = admit(scope, normalized, natural(this.#storage.now().getTime()));
			if (admission.status === 'existing') return admission;
			const lease = { attemptId: randomUUID(), ownerToken: randomUUID() };
			scope.attempts.push({ request: normalized, attemptId: lease.attemptId, ownerHash: digest(lease.ownerToken) });
			return lease;
		});
	}

	beginLaunch(scopeId: string, lease: PilotLease, identity: PilotLaunchIdentity): string {
		const normalized = launch(identity);
		return this.#update(scopeId, (scope) => {
			const row = this.#owned(scope, lease);
			if (row.launch || !active(row)) {
				throw new ModelUsageError('ERR_OPERATION_IN_PROGRESS', 'Pilot attempt cannot launch again');
			}
			const startedAtMs = natural(this.#storage.now().getTime());
			if (row.request.deadlineAtMs <= startedAtMs) {
				throw new ModelUsageError('ERR_OPERATION_TIMEOUT', 'Pilot launch deadline elapsed');
			}
			if (normalized.kind !== row.request.mode) throw new TypeError('Pilot launch kind does not match request');
			if (normalized.kind === 'cli-segment' && scope.attempts.some(({ launch: prior }) =>
				prior?.kind === 'cli-segment' && prior.bootId === normalized.bootId &&
				prior.device === normalized.device && prior.inode === normalized.inode)) {
				throw new TypeError('Pilot cgroup identity was already used');
			}
			row.launch = normalized;
			row.timing = { startedAtMs };
			return digest(normalized);
		});
	}

	recordProcess(scopeId: string, lease: PilotLease, identity: PilotProcessIdentity): void {
		const normalized = processIdentity(identity);
		this.#update(scopeId, (scope) => {
			const row = this.#owned(scope, lease);
			if (row.launch?.kind !== 'cli-segment' || !active(row) || (row.process && digest(row.process) !== digest(normalized))) {
				throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Pilot process identity mismatch');
			}
			row.process = normalized;
		});
	}

	/** Revoke the original launch gate before checking cgroup emptiness. */
	beginCliRecovery(scopeId: string, attemptId: string) {
		return this.#update(scopeId, (scope) => {
			const row = this.#attempt(scope, attemptId);
			if (row.launch?.kind !== 'cli-segment') {
				throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'No journaled CLI launch to recover');
			}
			if (!row.quiescenceHash) row.recoveryStarted = true;
			return { identity: row.launch, quiescenceHash: row.quiescenceHash };
		});
	}

	/** Accepts an evidence digest from the trusted process/bridge recovery implementation. */
	recordQuiescence(scopeId: string, attemptId: string, launchHash: string, evidenceHash: string): void {
		this.#update(scopeId, (scope) => {
			markQuiescent(this.#attempt(scope, attemptId), launchHash, evidenceHash, () => this.#storage.now());
		});
	}

	settleQuiescent(scopeId: string, lease: PilotLease, launchHash: string, evidenceHash: string, evidence: PilotUsage,
		modelObservation?: PilotModelObservation): void {
		const normalized = usage(evidence);
		this.#update(scopeId, (scope) => {
			const row = this.#owned(scope, lease);
			const wasQuiescent = row.quiescenceHash !== undefined;
			markQuiescent(row, launchHash, evidenceHash, () => this.#storage.now());
			settle(scope, row, normalized);
			if (modelObservation) {
				const identity = bindPilotModelIdentity(scopeId, row, modelObservation);
				if (wasQuiescent && row.modelIdentity?.bindingHash !== identity.bindingHash) {
					throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Cannot attach or replace settled pilot model identity');
				}
				row.modelIdentity = identity;
			}
		});
	}

	recordUsage(scopeId: string, lease: PilotLease, evidence: PilotUsage): void {
		const normalized = usage(evidence);
		this.#update(scopeId, (scope) => {
			settle(scope, this.#owned(scope, lease), normalized);
		});
	}

	abandonUnlaunched(scopeId: string, attemptId: string, evidenceHash: string): void {
		const proof = hash(evidenceHash);
		this.#update(scopeId, (scope) => {
			const row = this.#attempt(scope, attemptId);
			if (row.launch) {
				throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Pilot launch intent already exists');
			}
			settle(scope, row, { kind: 'proven-no-execution', evidenceHash: proof });
		});
	}

	reconcileRecoveredUsage(scopeId: string, attemptId: string, launchHash: string, evidence: PilotUsage): void {
		const normalized = usage(evidence);
		this.#update(scopeId, (scope) => {
			const row = this.#attempt(scope, attemptId);
			if (
				!row.launch || digest(row.launch) !== hash(launchHash) || !row.quiescenceHash ||
				normalized.kind === 'proven-no-execution'
			) throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Invalid recovered pilot accounting');
			settle(scope, row, normalized);
		});
	}

	inspect(scopeId: string) {
		const scope = this.#required(scopeId);
		return { ...scope, accounting: accounting(scope) };
	}
}
