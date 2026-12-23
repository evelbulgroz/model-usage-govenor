import { bindingDigest, digest, validateImplementationBinding, validateTaskSegmentLease, validateBridgeAcknowledgement, type BridgeDrainAcknowledgement, type ImplementationRunBinding, type TaskSegmentBridgeLease } from '../policy/implementation-contract.ts';
import { closed, object, required, safeInteger, string } from '../policy/policy-field-validators.ts';
import { validateOperationId } from '../policy/operation-request.ts';

export type SegmentUsage =
	| { kind: 'missing' | 'proven-no-execution' }
	| { kind: 'complete' | 'partial'; estimateMicrousd: number; inputTokens: number; outputTokens: number };

export interface SegmentObservation {
	canonicalVendor: 'openai';
	evidenceDigest: string;
	model?: string;
	modelCoverage?: 'partial' | 'complete';
}

export interface SegmentProcessIdentity {
	bootId: string;
	device: string;
	inode: string;
	group: string;
}

export interface SegmentRecord {
	operationId: string;
	inputDigest: string;
	lease: TaskSegmentBridgeLease;
	reservationMicrousd: number;
	admittedAtMs: number;
	deadlineAtMs: number;
	recoveryRequested: boolean;
	identity?: SegmentProcessIdentity;
	dispatchedAtMs?: number;
	endedAtMs?: number;
	reason?: 'completed' | 'interrupted' | 'invalid-output' | 'transport' | 'limit' | 'held' | 'overrun' | 'not-launched';
	closure?: { bridge: BridgeDrainAcknowledgement; processDigest: string };
	usage: SegmentUsage;
	observation?: SegmentObservation;
	output?: unknown;
}

export interface RegisteredImplementation {
	binding: ImplementationRunBinding;
	digest: string;
	overrun: boolean;
	segments: Record<string, SegmentRecord>;
	denials: Record<string, { inputDigest: string; lastAtMs: number; reason: string; count: number; terminal: boolean }>;
}

const ROOT = new Set(['binding', 'digest', 'overrun', 'segments', 'denials']);
const BASE_SEGMENT = new Set(['operationId', 'inputDigest', 'lease', 'reservationMicrousd', 'admittedAtMs', 'deadlineAtMs', 'recoveryRequested', 'usage']);
const SEGMENT = new Set([...BASE_SEGMENT, 'identity', 'dispatchedAtMs', 'endedAtMs', 'reason', 'closure', 'observation', 'output']);
const IDENTITY = new Set(['bootId', 'device', 'inode', 'group']);
const DENIAL = new Set(['inputDigest', 'lastAtMs', 'reason', 'count', 'terminal']);

export function validateSegmentProcessIdentity(input: unknown): SegmentProcessIdentity {
	const entry = object(input, 'segment process identity');
	closed(entry, IDENTITY, 'segment process identity');
	return {
		bootId: string(entry.bootId, 'boot id', /^[a-f0-9-]{36}$/),
		device: string(entry.device, 'device', /^\d{1,32}$/),
		inode: string(entry.inode, 'inode', /^\d{1,32}$/),
		group: string(entry.group, 'cgroup identity', /^[a-zA-Z0-9_-]{1,128}$/),
	};
}

export function validateSegmentUsage(input: unknown): SegmentUsage {
	const usage = object(input, 'segment usage');
	if (usage.kind === 'missing' || usage.kind === 'proven-no-execution') {
		closed(usage, new Set(['kind']), 'segment usage');
		return { kind: usage.kind };
	}
	if (usage.kind !== 'complete' && usage.kind !== 'partial') throw new TypeError('Invalid segment usage kind');
	closed(usage, new Set(['kind', 'estimateMicrousd', 'inputTokens', 'outputTokens']), 'segment usage');
	return {
		kind: usage.kind,
		estimateMicrousd: safeInteger(usage.estimateMicrousd, 'usage estimate'),
		inputTokens: safeInteger(usage.inputTokens, 'input tokens'),
		outputTokens: safeInteger(usage.outputTokens, 'output tokens'),
	};
}

export function validateSegmentObservation(input: unknown): SegmentObservation {
	const obs = object(input, 'segment observation');
	closed(obs, new Set(['canonicalVendor', 'evidenceDigest', 'model', 'modelCoverage']), 'segment observation');
	if (obs.canonicalVendor !== 'openai' ||
		(obs.modelCoverage !== undefined && obs.modelCoverage !== 'complete' && obs.modelCoverage !== 'partial') ||
		((obs.model === undefined) !== (obs.modelCoverage === undefined))) throw new TypeError('Invalid segment attribution');
	return {
		canonicalVendor: 'openai',
		evidenceDigest: digest(obs.evidenceDigest, 'vendor evidence'),
		...(obs.modelCoverage !== undefined ? { model: string(obs.model, 'model', /^[a-zA-Z0-9._:-]{1,128}$/), modelCoverage: obs.modelCoverage } : {}),
	};
}

export function validateRegisteredImplementation(input: unknown, runId: string): void {
	const state = object(input, 'implementation ledger');
	closed(state, ROOT, 'implementation ledger');
	required(state, ROOT, 'implementation ledger');
	const binding = validateImplementationBinding(state.binding);
	if (binding.runId !== runId || state.digest !== bindingDigest(binding) || typeof state.overrun !== 'boolean') {
		throw new TypeError('Implementation ledger binding mismatch');
	}
	const segments = object(state.segments, 'segment records');
	for (const [id, raw] of Object.entries(segments)) {
		validateOperationId(id);
		const row = object(raw, 'segment record');
		closed(row, SEGMENT, 'segment record');
		required(row, BASE_SEGMENT, 'segment record');
		const lease = validateTaskSegmentLease(row.lease);
		if (binding.transport !== 'cli-segment' || row.operationId !== id || lease.operationId !== id ||
			lease.runId !== runId || typeof row.recoveryRequested !== 'boolean') throw new TypeError('Invalid segment binding');
		digest(row.inputDigest, 'segment input digest');
		safeInteger(row.reservationMicrousd, 'segment reservation', { positive: true });
		const started = safeInteger(row.admittedAtMs, 'admission time');
		const deadline = safeInteger(row.deadlineAtMs, 'operation deadline', { positive: true });
		if (deadline <= started || deadline > binding.deadlineAtMs) throw new TypeError('Invalid segment deadline');
		if (row.identity !== undefined) validateSegmentProcessIdentity(row.identity);
		for (const key of ['dispatchedAtMs', 'endedAtMs']) if (row[key] !== undefined) safeInteger(row[key], key);
		const usage = validateSegmentUsage(row.usage);
		if (row.closure !== undefined) {
			const closure = object(row.closure, 'segment closure');
			closed(closure, new Set(['bridge', 'processDigest']), 'segment closure');
			validateBridgeAcknowledgement(closure.bridge, lease);
			digest(closure.processDigest, 'process closure evidence');
		}
		if (row.observation !== undefined) validateSegmentObservation(row.observation);
		if (usage.kind === 'proven-no-execution' && (row.dispatchedAtMs !== undefined || !row.closure)) throw new TypeError('Invalid non-execution proof');
		if (row.output !== undefined && (row.reason !== 'completed' || !row.closure)) throw new TypeError('Output requires a closed completion');
	}
	for (const [id, raw] of Object.entries(object(state.denials, 'segment denials'))) {
		validateOperationId(id);
		const row = object(raw, 'segment denial');
		closed(row, DENIAL, 'segment denial');
		digest(row.inputDigest, 'denial binding');
		safeInteger(row.lastAtMs, 'denial time');
		safeInteger(row.count, 'denial count', { positive: true });
		string(row.reason, 'denial reason', /^[a-z-]{1,64}$/);
		if (typeof row.terminal !== 'boolean') throw new TypeError('Invalid terminal denial');
	}
}

export function segmentCharge(row: SegmentRecord): number {
	if (row.usage.kind === 'proven-no-execution') return 0;
	if (row.usage.kind === 'complete' && row.closure) return row.usage.estimateMicrousd;
	return Math.max(row.reservationMicrousd, 'estimateMicrousd' in row.usage ? row.usage.estimateMicrousd : 0);
}
