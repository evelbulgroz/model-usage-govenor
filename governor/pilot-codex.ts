import { assertCodexReasoningEffort, CodexSegmentAdapter, type CodexInvocation, type CodexProcess, type CodexSegmentRequest, type CodexSegmentResult } from '../adapters/codex-segment.ts';
import { digest, hash, natural, type PilotLaunchIdentity, type PilotProcessIdentity, type PilotRequest, type PilotUsage } from '../ledger/ledger-pilot-records.ts';
import type { PilotScopeLedger } from '../ledger/ledger-pilot.ts';
import { ModelUsageError } from '../policy/errors.ts';
import { readPilotModelObservation } from './pilot-model-observation.ts';

/**
 * A trusted launcher can prepare isolation resources but must not start a child
 * until launch is called. The journal stores its verified cgroup identity first.
 */
export interface PreparedCodexLaunch {
	readonly identity: Extract<PilotLaunchIdentity, { kind: 'cli-segment' }>;
	launch(invocation: CodexInvocation, signal: AbortSignal, recordProcess: (process: PilotProcessIdentity) => void):
		CodexProcess | 'proven-not-launched';
	stop(): Promise<'quiescent' | 'unverified'>;
	quiescenceEvidence(): Promise<string | undefined>;
	readModelObservation?(): Uint8Array | undefined;
	dispose?(): void;
}

type UsageReport = Pick<Extract<CodexSegmentResult, { usageAccountingSource: 'codex-turn-usage' }>, 'usage' | 'usageCompleteness'>;
type SegmentOutcome =
	| { readonly status: 'existing'; readonly active: boolean; readonly attemptId: string }
	| { readonly status: 'blocked'; readonly reason: 'preparation' | 'quiescence' | 'overrun' | 'model-identity'; readonly attemptId: string }
	| { readonly status: 'finished'; readonly result: CodexSegmentResult; readonly attemptId: string;
		readonly author?: {
			readonly canonicalVendor: 'openai';
			readonly scopeId: string;
			readonly attemptId: string;
			readonly operationId: string;
			readonly inputHash: string;
			readonly evidenceHash: string;
		};
	};

function pricedUsage(result: CodexSegmentResult, estimate: (report: UsageReport) => number | undefined): PilotUsage {
	if (result.usageAccountingSource !== 'codex-turn-usage') return { kind: 'missing' };
	try {
		const amount = estimate({ usage: result.usage, usageCompleteness: result.usageCompleteness });
		if (amount === undefined) return { kind: 'missing' };
		return { kind: result.usageCompleteness, estimatedMicrousd: natural(amount) };
	} catch {
		return { kind: 'missing' };
	}
}

export function codexPilotInputHash(
	segment: Pick<CodexSegmentRequest, 'prompt' | 'structuredOutputSchema' | 'reasoningEffort'>,
	model: string,
	candidateBindingHash: string,
	launchConfigHash: string,
	requireModelIdentity = false,
): string {
	assertCodexReasoningEffort(segment.reasoningEffort);
	return digest({
		model, prompt: segment.prompt, schema: segment.structuredOutputSchema,
		candidateBindingHash: hash(candidateBindingHash), launchConfigHash: hash(launchConfigHash),
		...(requireModelIdentity && { requireModelIdentity }),
		...(segment.reasoningEffort === undefined ? {} : { reasoningEffort: segment.reasoningEffort }),
	});
}

/** Internal composition point. No default launcher, pricing, or public route is supplied. */
export async function executePilotCodex({
	ledger, scopeId, admission, segment, model, candidateBindingHash, launchConfigHash, requireModelIdentity = false,
	prepare, estimate, now = Date.now,
}: {
	ledger: PilotScopeLedger;
	scopeId: string;
	admission: PilotRequest;
	segment: Omit<CodexSegmentRequest, 'attemptId' | 'operationId'>;
	model: string;
	candidateBindingHash: string;
	launchConfigHash: string;
	requireModelIdentity?: boolean;
	prepare(binding: { readonly scopeId: string; readonly attemptId: string }): Promise<PreparedCodexLaunch>;
	estimate(report: UsageReport): number | undefined;
	now?: () => number;
}): Promise<SegmentOutcome> {
	admission = { ...admission };
	segment = { ...segment, structuredOutputSchema: structuredClone(segment.structuredOutputSchema) };
	if (admission.mode !== 'cli-segment') throw new TypeError('Expected Codex segment admission');
	if (admission.phase === 'smoke' && (!requireModelIdentity || !ledger.inspect(scopeId).registration.smokeOperations)) {
		throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Codex smoke requires exact operation bindings and model observation');
	}
	if (admission.inputHash !== codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash, requireModelIdentity)) {
		throw new ModelUsageError('ERR_OPERATION_ID_REUSED', 'Codex request differs from its approved binding');
	}
	const lease = ledger.reserve(scopeId, admission);
	if ('status' in lease) return lease;
	const { attemptId } = lease;
	const prelaunchProof = digest({ attemptId, reason: 'no-launch-intent' });
	let launchHash: string | undefined;
	let result: CodexSegmentResult;
	let prepared: PreparedCodexLaunch | undefined;
	try {
		const launch = prepared = await prepare({ scopeId, attemptId });
		const adapter = new CodexSegmentAdapter({
			model,
			supervisor: {
				launch(invocation, signal) {
					launchHash = ledger.beginLaunch(scopeId, lease, launch.identity);
					return launch.launch(invocation, signal, (process) => ledger.recordProcess(scopeId, lease, process));
				},
				stop: () => launch.stop(),
			},
		});
		const remaining = Math.min(admission.deadlineAtMs - now(), 2_147_483_647);
		const signal = remaining <= 0
			? AbortSignal.abort()
			: AbortSignal.any([segment.signal, AbortSignal.timeout(remaining)]);
		result = await adapter.execute({ ...segment, signal, operationId: admission.operationId, attemptId });
	} catch {
		if (launchHash) throw new ModelUsageError('ERR_USAGE_RECONCILIATION_FAILED', 'Codex launch requires recovery');
		ledger.abandonUnlaunched(scopeId, attemptId, prelaunchProof);
		prepared?.dispose?.();
		return { status: 'blocked', reason: 'preparation', attemptId };
	}
	if (!launchHash) {
		ledger.abandonUnlaunched(scopeId, attemptId, prelaunchProof);
		prepared.dispose?.();
		return { status: 'finished', result, attemptId };
	}
	const observed = pricedUsage(result, estimate);
	let proof: string | undefined;
	if (result.quiescence === 'verified') {
		try {
			proof = hash(await prepared.quiescenceEvidence());
		} catch {
			// A terminal result without verifiable closure still holds the active slot.
		}
	}
	if (!proof) {
		ledger.recordUsage(scopeId, lease, observed);
		return { status: 'blocked', reason: 'quiescence', attemptId };
	}
	const settlement = result.status === 'failed' && result.executionProvenFalse
		? { kind: 'proven-no-execution' as const, evidenceHash: proof }
		: observed;
	let identity;
	if (requireModelIdentity && result.status === 'succeeded' && settlement.kind === 'complete' &&
		settlement.estimatedMicrousd <= admission.estimatedMicrousd) {
		try {
			const bytes = prepared.readModelObservation?.();
			if (bytes) identity = readPilotModelObservation(bytes);
		} catch {
			// Identity is separate from cost settlement.
		}
	}
	ledger.settleQuiescent(scopeId, lease, launchHash, proof, settlement, identity);
	prepared.dispose?.();
	if ('estimatedMicrousd' in observed && observed.estimatedMicrousd > admission.estimatedMicrousd) {
		return { status: 'blocked', reason: 'overrun', attemptId };
	}
	if (requireModelIdentity && result.status === 'succeeded' && !identity) {
		return { status: 'blocked', reason: 'model-identity', attemptId };
	}
	return {
		status: 'finished', result, attemptId,
		...(result.status === 'succeeded' && { author: {
			canonicalVendor: 'openai', scopeId, attemptId, operationId: admission.operationId,
			inputHash: admission.inputHash, evidenceHash: digest({ launchHash, proof, inputHash: admission.inputHash }),
		} }),
	};
}
