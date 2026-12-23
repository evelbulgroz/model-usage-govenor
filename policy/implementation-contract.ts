import { createHash } from 'node:crypto';
import { IDENTIFIER, closed, object, required, safeInteger, string, stringArray } from './policy-field-validators.ts';
import { canonicalJson, validateOperationId, validateRunId } from './operation-request.ts';

export interface ImplementationRunBinding {
	schemaVersion: '1.0.0';
	runId: string;
	consumer: string;
	profile: string;
	criticProfiles: string[];
	routeId: string;
	transport: 'api-call' | 'cli-segment';
	approvalDigest: string;
	baseCommitSha: string;
	planDigest: string;
	policyDigest: string;
	runtimeDigest: string;
	dataScopeDigest: string;
	credentialMode: string;
	deadlineAtMs: number;
	costCeilingMicrousd: number;
}

export interface ImplementationBindingRef {
	runId: string;
	digest: string;
}

export interface PriorImplementationRunOperation {
	operationId: string;
	consumer: string;
	profile: string;
}

export interface TaskSegmentBridgeLease {
	schemaVersion: '1.0.0';
	leaseId: string;
	runId: string;
	taskId: string;
	operationId: string;
	attemptId: string;
	initialRevision: string;
	endpointIdentity: string;
	recoveryLocator: string;
}

export interface BridgeDrainAcknowledgement {
	schemaVersion: '1.0.0';
	leaseDigest: string;
	fenceSequence: number;
	finalRevision: string;
	disposition: 'drained' | 'candidate-invalidated';
}

const BINDING = new Set([
	'schemaVersion', 'runId', 'consumer', 'profile', 'criticProfiles', 'routeId', 'transport',
	'approvalDigest', 'baseCommitSha', 'planDigest', 'policyDigest', 'runtimeDigest', 'dataScopeDigest',
	'credentialMode', 'deadlineAtMs', 'costCeilingMicrousd',
]);
const LEASE = new Set([
	'schemaVersion', 'leaseId', 'runId', 'taskId', 'operationId', 'attemptId', 'initialRevision',
	'endpointIdentity', 'recoveryLocator',
]);
const REF = new Set(['runId', 'digest']);
const ACK = new Set(['schemaVersion', 'leaseDigest', 'fenceSequence', 'finalRevision', 'disposition']);

export function bindingDigest(input: unknown): string {
	return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

export function taskSegmentEndpointDigest(url: string): string {
	return bindingDigest(url);
}

export function taskSegmentLeaseDigest(lease: TaskSegmentBridgeLease): string {
	return bindingDigest(validateTaskSegmentLease(lease));
}

export function digest(value: unknown, name: string): string {
	return string(value, name, /^[a-f0-9]{64}$/);
}

function record(input: unknown, keys: Set<string>, name: string): Record<string, unknown> {
	const data = object(input, name);
	closed(data, keys, name);
	required(data, keys, name);
	return data;
}

export function validateImplementationBinding(input: unknown): ImplementationRunBinding {
	const row = record(input, BINDING, 'implementation run binding');
	if (row.schemaVersion !== '1.0.0' || (row.transport !== 'api-call' && row.transport !== 'cli-segment')) {
		throw new TypeError('Invalid implementation run version or transport');
	}
	validateRunId(row.runId);
	for (const key of ['consumer', 'profile', 'routeId', 'credentialMode']) string(row[key], key, IDENTIFIER);
	for (const key of ['approvalDigest', 'planDigest', 'policyDigest', 'runtimeDigest', 'dataScopeDigest']) digest(row[key], key);
	string(row.baseCommitSha, 'baseCommitSha', /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
	safeInteger(row.deadlineAtMs, 'deadlineAtMs', { positive: true });
	safeInteger(row.costCeilingMicrousd, 'costCeilingMicrousd', { positive: true });
	const critics = stringArray(row.criticProfiles, 'criticProfiles');
	if (critics.some(profile => !IDENTIFIER.test(profile) || profile === row.profile) || new Set(critics).size !== critics.length) {
		throw new TypeError('Implementation and critic profiles must be distinct');
	}
	return row as unknown as ImplementationRunBinding;
}

export function validateBindingRef(input: unknown): ImplementationBindingRef {
	const row = record(input, REF, 'implementation binding reference');
	return { runId: validateRunId(row.runId), digest: digest(row.digest, 'binding digest') };
}

export function validateTaskSegmentLease(input: unknown): TaskSegmentBridgeLease {
	const row = record(input, LEASE, 'task segment bridge lease');
	if (row.schemaVersion !== '1.0.0') throw new TypeError('Invalid bridge lease version');
	validateRunId(row.runId);
	validateOperationId(row.operationId);
	for (const key of ['taskId', 'attemptId', 'leaseId', 'recoveryLocator']) string(row[key], key, IDENTIFIER);
	digest(row.initialRevision, 'initialRevision');
	digest(row.endpointIdentity, 'endpointIdentity');
	return row as unknown as TaskSegmentBridgeLease;
}

export function validateBridgeAcknowledgement(input: unknown, lease: TaskSegmentBridgeLease): BridgeDrainAcknowledgement {
	const row = record(input, ACK, 'bridge drain acknowledgement');
	if (row.schemaVersion !== '1.0.0' || row.leaseDigest !== taskSegmentLeaseDigest(lease) ||
		(row.disposition !== 'drained' && row.disposition !== 'candidate-invalidated')) {
		throw new TypeError('Unbound bridge acknowledgement');
	}
	safeInteger(row.fenceSequence, 'fenceSequence', { positive: true });
	digest(row.finalRevision, 'finalRevision');
	return row as unknown as BridgeDrainAcknowledgement;
}
