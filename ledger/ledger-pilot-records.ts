import { createHash } from 'node:crypto';
import { canonicalJson, validateOperationId, validateRunId } from '../policy/operation-request.ts';

type Mode = 'api-call' | 'cli-segment';

export interface PilotMember {
	readonly runId: string;
	readonly phase: string;
	readonly profile: string;
	readonly routeId: string;
	readonly mode: Mode;
}

export interface PilotRegistration {
	readonly scopeId: string;
	readonly policyHash: string;
	readonly ceilingMicrousd: number;
	readonly deadlineAtMs?: number;
	readonly members: readonly PilotMember[];
	readonly phaseCeilings?: readonly PilotPhaseCeiling[];
	readonly smokeOperations?: readonly PilotSmokeOperation[];
	readonly smokePolicyFileSha256?: string;
}

interface PilotPhaseCeiling {
	readonly runId: string;
	readonly phase: string;
	readonly ceilingMicrousd: number;
}

interface PilotSmokeOperation {
	readonly runId: string;
	readonly operationId: string;
	readonly inputHash: string;
	readonly estimatedMicrousd: number;
}

export interface PilotRequest extends PilotMember {
	readonly registrationHash: string;
	readonly operationId: string;
	readonly inputHash: string;
	readonly estimatedMicrousd: number;
	readonly deadlineAtMs: number;
}

export type PilotLaunchIdentity =
	| { readonly kind: 'api-call' }
	| {
		readonly kind: 'cli-segment';
		readonly bootId: string;
		readonly cgroupPath: string;
		readonly device: string;
		readonly inode: string;
	};

export interface PilotProcessIdentity {
	readonly pid: number;
	readonly startTicks: string;
}

export type PilotUsage =
	| { readonly kind: 'missing' }
	| { readonly kind: 'partial' | 'complete'; readonly estimatedMicrousd: number }
	| { readonly kind: 'proven-no-execution'; readonly evidenceHash: string };

export interface PilotModelObservation {
	readonly model: string;
	readonly exchangeCount: number;
	readonly transcriptHash: string;
}

export interface PilotModelIdentity extends PilotModelObservation {
	readonly bindingHash: string;
}

export interface PilotAttempt {
	readonly request: PilotRequest;
	readonly attemptId: string;
	readonly ownerHash: string;
	launch?: PilotLaunchIdentity;
	process?: PilotProcessIdentity;
	timing?: { readonly startedAtMs: number; readonly finishedAtMs?: number };
	recoveryStarted?: true;
	quiescenceHash?: string;
	usage?: PilotUsage;
	modelIdentity?: PilotModelIdentity;
}

export interface PilotEnvelope {
	readonly schemaVersion: '1.0.0';
	readonly registration: PilotRegistration;
	readonly registrationHash: string;
	blockedByOverrun: boolean;
	readonly attempts: PilotAttempt[];
}

export function digest(value: unknown): string {
	return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected pilot record');
	return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[]): void {
	if (Object.keys(value).some((key) => !keys.includes(key))) throw new TypeError('Unexpected pilot field');
}

function matches(value: unknown, pattern: RegExp): string {
	if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError('Invalid pilot identity');
	return value;
}

export function hash(value: unknown): string {
	return matches(value, /^[a-f0-9]{64}$/);
}

export function natural(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new TypeError('Invalid pilot allowance or clock');
	}
	return value;
}

function member(value: Record<string, unknown>): PilotMember {
	if (value.mode !== 'api-call' && value.mode !== 'cli-segment') throw new TypeError('Invalid pilot mode');
	return {
		runId: validateRunId(value.runId),
		phase: matches(value.phase, /^[\w:-]{1,120}$/),
		profile: matches(value.profile, /^[\w:-]{1,120}$/),
		routeId: matches(value.routeId, /^[\w:-]{1,120}$/),
		mode: value.mode,
	};
}

export function memberOf(request: PilotRequest): PilotMember {
	const { runId, phase, profile, routeId, mode } = request;
	return { runId, phase, profile, routeId, mode };
}

export function registration(value: unknown): PilotRegistration {
	const record = object(value);
	exact(record, ['scopeId', 'policyHash', 'ceilingMicrousd', 'deadlineAtMs', 'members', 'phaseCeilings',
		'smokeOperations', 'smokePolicyFileSha256']);
	if ((record.smokeOperations === undefined) !== (record.smokePolicyFileSha256 === undefined)) {
		throw new TypeError('Exact smoke operations require a committed policy file digest');
	}
	if (!Array.isArray(record.members) || !record.members.length) throw new TypeError('Pilot membership is empty');
	const members = record.members.map((value: unknown) => {
		const row = object(value);
		exact(row, ['runId', 'phase', 'profile', 'routeId', 'mode']);
		return member(row);
	});
	const identities = new Set(members.map(digest));
	if (identities.size !== members.length) throw new TypeError('Duplicate pilot member');
	const ceilingMicrousd = natural(record.ceilingMicrousd);
	if (!ceilingMicrousd) throw new TypeError('Pilot ceiling must be positive');
	let phaseCeilings: PilotPhaseCeiling[] | undefined;
	if (record.phaseCeilings !== undefined) {
		const key = ({ runId, phase }: Pick<PilotMember, 'runId' | 'phase'>) => `${runId}\0${phase}`;
		const expected = new Set(members.map(key));
		if (!Array.isArray(record.phaseCeilings) || record.smokeOperations || record.phaseCeilings.length !== expected.size) {
			throw new TypeError('Pilot phase ceilings must cover every approved run and phase');
		}
		phaseCeilings = record.phaseCeilings.map((value: unknown) => {
			const row = object(value);
			exact(row, ['runId', 'phase', 'ceilingMicrousd']);
			const limit = {
				runId: validateRunId(row.runId), phase: matches(row.phase, /^[\w:-]{1,120}$/),
				ceilingMicrousd: natural(row.ceilingMicrousd),
			};
			if (!limit.ceilingMicrousd || !expected.delete(key(limit))) throw new TypeError('Invalid pilot phase ceiling');
			return limit;
		});
		if (phaseCeilings.reduce((sum, limit) => sum + BigInt(limit.ceilingMicrousd), 0n) > BigInt(ceilingMicrousd)) {
			throw new TypeError('Pilot phase ceilings exceed the scope ceiling');
		}
	}
	let smokeOperations: PilotSmokeOperation[] | undefined;
	if (record.smokeOperations !== undefined) {
		if (!Array.isArray(record.smokeOperations) || record.smokeOperations.length !== 2 || members.length !== 2 ||
			members[0]?.mode !== 'api-call' || members[1]?.mode !== 'cli-segment' ||
			members.some(row => row.phase !== 'smoke') || members[0].runId === members[1].runId || record.deadlineAtMs === undefined) {
			throw new TypeError('Expected two ordered smoke operations with an absolute deadline');
		}
		smokeOperations = record.smokeOperations.map((value: unknown, index: number) => {
			const row = object(value);
			exact(row, ['runId', 'operationId', 'inputHash', 'estimatedMicrousd']);
			const runId = validateRunId(row.runId);
			const estimatedMicrousd = natural(row.estimatedMicrousd);
			if (runId !== members[index]?.runId || estimatedMicrousd === 0) throw new TypeError('Invalid smoke operation binding');
			return { runId, operationId: validateOperationId(row.operationId), inputHash: hash(row.inputHash), estimatedMicrousd };
		});
		const [api, codex] = smokeOperations;
		if (!api || !codex || api.operationId === codex.operationId ||
			api.estimatedMicrousd !== ceilingMicrousd - codex.estimatedMicrousd) throw new TypeError('Invalid smoke reservation split');
	}
	return {
		scopeId: validateRunId(record.scopeId), policyHash: hash(record.policyHash), ceilingMicrousd, members,
		...(phaseCeilings === undefined ? {} : { phaseCeilings }),
		...(record.deadlineAtMs === undefined ? {} : { deadlineAtMs: natural(record.deadlineAtMs) }),
		...(smokeOperations === undefined ? {} : { smokeOperations, smokePolicyFileSha256: hash(record.smokePolicyFileSha256) }),
	};
}

export function matchesSmokeOperation(grant: PilotRegistration, input: PilotRequest): boolean {
	if (!grant.smokeOperations) return true;
	return grant.deadlineAtMs === input.deadlineAtMs && grant.smokeOperations.some(row =>
		row.runId === input.runId && row.operationId === input.operationId &&
		row.inputHash === input.inputHash && row.estimatedMicrousd === input.estimatedMicrousd);
}

export function request(value: unknown): PilotRequest {
	const record = object(value);
	exact(record, [
		'runId', 'phase', 'profile', 'routeId', 'mode', 'registrationHash', 'operationId',
		'inputHash', 'estimatedMicrousd', 'deadlineAtMs',
	]);
	const estimatedMicrousd = natural(record.estimatedMicrousd);
	if (!estimatedMicrousd) throw new TypeError('Pilot reservation must be positive');
	return {
		...member(record), registrationHash: hash(record.registrationHash),
		operationId: validateOperationId(record.operationId), inputHash: hash(record.inputHash),
		estimatedMicrousd, deadlineAtMs: natural(record.deadlineAtMs),
	};
}

export function launch(value: unknown): PilotLaunchIdentity {
	const record = object(value);
	if (record.kind === 'api-call') {
		exact(record, ['kind']);
		return { kind: 'api-call' };
	}
	if (record.kind !== 'cli-segment') throw new TypeError('Invalid pilot launch kind');
	exact(record, ['kind', 'bootId', 'cgroupPath', 'device', 'inode']);
	const cgroupPath = matches(record.cgroupPath, /^[\w.-]+(?:\/[\w.-]+)*$/);
	if (cgroupPath.split('/').some((name) => name === '.' || name === '..')) {
		throw new TypeError('Invalid pilot cgroup identity');
	}
	return {
		kind: 'cli-segment', cgroupPath,
		bootId: matches(record.bootId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
		device: matches(record.device, /^\d{1,20}$/),
		inode: matches(record.inode, /^[1-9]\d{0,19}$/),
	};
}

export function processIdentity(value: unknown): PilotProcessIdentity {
	const record = object(value);
	exact(record, ['pid', 'startTicks']);
	const pid = natural(record.pid);
	if (!pid) throw new TypeError('Invalid process ID');
	return { pid, startTicks: matches(record.startTicks, /^\d{1,20}$/) };
}

export function usage(value: unknown): PilotUsage {
	const record = object(value);
	switch (record.kind) {
		case 'missing':
			exact(record, ['kind']);
			return { kind: record.kind };
		case 'proven-no-execution':
			exact(record, ['kind', 'evidenceHash']);
			return { kind: record.kind, evidenceHash: hash(record.evidenceHash) };
		case 'partial':
		case 'complete':
			exact(record, ['kind', 'estimatedMicrousd']);
			return { kind: record.kind, estimatedMicrousd: natural(record.estimatedMicrousd) };
		default:
			throw new TypeError('Invalid pilot usage');
	}
}

export function active(attempt: PilotAttempt): boolean {
	return !attempt.quiescenceHash && attempt.usage?.kind !== 'proven-no-execution';
}

export function bindPilotModelIdentity(scopeId: string, row: PilotAttempt, value: unknown): PilotModelIdentity {
	const evidence = object(value);
	exact(evidence, ['model', 'exchangeCount', 'transcriptHash']);
	const observed = {
		model: matches(evidence.model, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u),
		exchangeCount: natural(evidence.exchangeCount),
		transcriptHash: hash(evidence.transcriptHash),
	};
	const validLaunch = row.launch?.kind === 'api-call' ? observed.exchangeCount === 1 && !row.process
		: row.launch?.kind === 'cli-segment' && Boolean(row.process) && observed.exchangeCount > 0;
	if (!validLaunch || !row.quiescenceHash || row.recoveryStarted || row.usage?.kind !== 'complete' ||
		row.usage.estimatedMicrousd > row.request.estimatedMicrousd) {
		throw new TypeError('Model identity requires a settled pilot launch with complete accounting');
	}
	return {
		...observed,
		bindingHash: digest({ scopeId, attemptId: row.attemptId, request: row.request, launch: row.launch,
			process: row.process, quiescenceHash: row.quiescenceHash, usage: row.usage, observed }),
	};
}

function attemptTiming(value: unknown, launched: boolean, quiescent: boolean, deadlineAtMs: number): PilotAttempt['timing'] {
	if (value === undefined) return undefined;
	const record = object(value);
	exact(record, ['startedAtMs', 'finishedAtMs']);
	const startedAtMs = natural(record.startedAtMs);
	const finishedAtMs = record.finishedAtMs === undefined ? undefined : natural(record.finishedAtMs);
	if (!launched || startedAtMs >= deadlineAtMs ||
		(finishedAtMs !== undefined && (!quiescent || finishedAtMs < startedAtMs))) {
		throw new TypeError('Invalid pilot operation timing');
	}
	return finishedAtMs === undefined ? { startedAtMs } : { startedAtMs, finishedAtMs };
}

export function envelope(value: unknown, scopeId: string): PilotEnvelope {
	const record = object(value);
	exact(record, ['schemaVersion', 'registration', 'registrationHash', 'blockedByOverrun', 'attempts']);
	const grant = registration(record.registration);
	if (
		grant.scopeId !== scopeId || record.schemaVersion !== '1.0.0' ||
		record.registrationHash !== digest(grant) || typeof record.blockedByOverrun !== 'boolean' ||
		!Array.isArray(record.attempts)
	) throw new TypeError('Invalid pilot envelope');
	const attempts = record.attempts.map((value: unknown): PilotAttempt => {
		const row = object(value);
		exact(row, ['request', 'attemptId', 'ownerHash', 'launch', 'process', 'timing', 'recoveryStarted', 'quiescenceHash', 'usage', 'modelIdentity']);
		const bound = request(row.request);
		const identity = row.launch === undefined ? undefined : launch(row.launch);
		const process = row.process === undefined ? undefined : processIdentity(row.process);
		const quiescenceHash = row.quiescenceHash === undefined ? undefined : hash(row.quiescenceHash);
		const accounted = row.usage === undefined ? undefined : usage(row.usage);
		const timing = attemptTiming(row.timing, Boolean(identity), Boolean(quiescenceHash), bound.deadlineAtMs);
		if (
			bound.registrationHash !== record.registrationHash ||
			!matchesSmokeOperation(grant, bound) ||
			!grant.members.some((approved) => digest(approved) === digest(memberOf(bound))) ||
			(identity && identity.kind !== bound.mode) ||
			(!identity && (process || quiescenceHash || (accounted && accounted.kind !== 'proven-no-execution'))) ||
			(process && identity?.kind !== 'cli-segment') ||
			(row.recoveryStarted !== undefined && (row.recoveryStarted !== true || identity?.kind !== 'cli-segment')) ||
			(accounted?.kind === 'proven-no-execution' && identity && (!quiescenceHash || process))
		) throw new TypeError('Invalid pilot attempt binding');
		const attempt: PilotAttempt = {
			request: bound, attemptId: validateOperationId(row.attemptId), ownerHash: hash(row.ownerHash),
			...(identity && { launch: identity }), ...(process && { process }), ...(quiescenceHash && { quiescenceHash }),
			...(timing && { timing }),
			...(row.recoveryStarted === true && { recoveryStarted: true }),
			...(accounted && { usage: accounted }),
		};
		if (row.modelIdentity !== undefined) {
			const { bindingHash, ...observation } = object(row.modelIdentity);
			attempt.modelIdentity = bindPilotModelIdentity(scopeId, attempt, observation);
			if (attempt.modelIdentity.bindingHash !== bindingHash) throw new TypeError('Invalid pilot model identity binding');
		}
		return attempt;
	});
	if (
		(grant.smokeOperations && attempts.some((row, index) =>
			row.request.mode !== grant.members[index]?.mode ||
			(index === 1 && attempts[0]?.modelIdentity?.exchangeCount !== 1))) ||
		new Set(attempts.map((row) => row.attemptId)).size !== attempts.length ||
		new Set(attempts.map((row) => digest([row.request.runId, row.request.operationId]))).size !== attempts.length ||
		attempts.filter(active).length > 1 ||
		attempts.some((row) =>
			row.usage && 'estimatedMicrousd' in row.usage &&
			row.usage.estimatedMicrousd > row.request.estimatedMicrousd && !record.blockedByOverrun)
	) throw new TypeError('Invalid pilot accounting state');
	return {
		schemaVersion: '1.0.0', registration: grant, registrationHash: record.registrationHash,
		blockedByOverrun: record.blockedByOverrun, attempts,
	};
}
