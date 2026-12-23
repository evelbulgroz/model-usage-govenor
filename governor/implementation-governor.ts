import { ModelUsageLedger } from '../ledger/ledger.ts';
import { admitSegment, mutateSegment, registerBinding } from '../ledger/implementation-ledger.ts';
import { recordImplementationRejection } from '../ledger/implementation-rejections.ts';
import { segmentCharge, validateSegmentObservation, validateSegmentProcessIdentity, type SegmentRecord, type SegmentUsage } from '../ledger/implementation-records.ts';
import { ModelUsageError } from '../policy/errors.ts';
import {
	bindingDigest, digest, validateBindingRef, validateBridgeAcknowledgement, validateImplementationBinding,
	validateTaskSegmentLease, type ImplementationBindingRef, type ImplementationRunBinding, type TaskSegmentBridgeLease,
} from '../policy/implementation-contract.ts';
import { validateOperationId } from '../policy/operation-request.ts';
import { closed, deepFreeze, object, safeInteger } from '../policy/policy-field-validators.ts';
import { loadPolicy } from '../policy/policy.ts';
import type { SegmentProfile } from '../policy/segment-policy.ts';
import { type CodexRuntimeConfiguration, type CodexRuntime, type SegmentClosure, type TaskSegmentBridgeProvider, createCodexRuntime } from './codex-runtime.ts';
import type { GovernorOptions } from './governor-reservation.ts';
import { estimatePilotCodexTurn } from './pilot-codex-pricing.ts';
import { assertStrictModeSchemaCompleteness, matchesSchema, validateSchemaDefinition, type StructuredOutputSchema } from './structured-output-schema.ts';

export interface TaskSegmentRequest {
	schemaVersion: '1.0.0';
	implementationBindingRef: ImplementationBindingRef;
	lease: TaskSegmentBridgeLease;
	phase: 'implementation' | 'repair';
	deadlineAtMs: number;
	prompt: string;
	structuredOutputSchema: StructuredOutputSchema;
}

export interface ImplementationGovernorOptions extends GovernorOptions {
	ledgerWrites?: 'readers-upgraded';
	codex?: CodexRuntimeConfiguration;
	bridge?: TaskSegmentBridgeProvider;
	authorizeRun(binding: Readonly<ImplementationRunBinding>): boolean | Promise<boolean>;
	authorizeTask(binding: Readonly<ImplementationRunBinding>, request: Readonly<TaskSegmentRequest>): boolean | Promise<boolean>;
	authorizeRecovery(ref: Readonly<ImplementationBindingRef>, operationId: string): boolean | Promise<boolean>;
}

const REQUEST_KEYS = new Set(['schemaVersion', 'implementationBindingRef', 'lease', 'phase', 'deadlineAtMs', 'prompt', 'structuredOutputSchema']);
const MAX_TIMEOUT = 3_600_000;

function requestContract(input: unknown): TaskSegmentRequest {
	const req = object(structuredClone(input), 'task segment request');
	closed(req, REQUEST_KEYS, 'task segment request');
	if (req.schemaVersion !== '1.0.0' || (req.phase !== 'implementation' && req.phase !== 'repair') ||
		typeof req.prompt !== 'string' || !req.prompt.trim() || Buffer.byteLength(req.prompt) > 4_000_000) {
		throw new TypeError('Invalid task segment request');
	}
	const ref = validateBindingRef(req.implementationBindingRef);
	const lease = validateTaskSegmentLease(req.lease);
	if (lease.runId !== ref.runId) throw new TypeError('Task segment references a different run');
	const schema = req.structuredOutputSchema;
	validateSchemaDefinition(schema);
	assertStrictModeSchemaCompleteness(schema);
	return {
		schemaVersion: '1.0.0', implementationBindingRef: ref, lease, phase: req.phase, prompt: req.prompt,
		structuredOutputSchema: schema as StructuredOutputSchema,
		deadlineAtMs: safeInteger(req.deadlineAtMs, 'segment deadline', { positive: true }),
	};
}

function activeRecord(row: SegmentRecord) {
	return row.closure === undefined;
}

function inspectRecord(binding: ImplementationRunBinding, row: SegmentRecord, nowMs: number) {
	const { lease, observation, usage } = row;
	const exposureMicrousd = segmentCharge(row);
	return {
		schemaVersion: '1.0.0' as const, runId: lease.runId, taskId: lease.taskId, operationId: lease.operationId,
		attemptId: lease.attemptId, candidateRevision: lease.initialRevision, transport: 'cli-segment' as const,
		requestedRouteId: binding.routeId, actualRouteId: row.dispatchedAtMs === undefined ? null : binding.routeId,
		identity: observation ?? null,
		status: row.reason === 'completed' ? 'completed' as const
			: row.reason === 'held' || (activeRecord(row) && (row.recoveryRequested || row.deadlineAtMs <= nowMs)) ? 'held' as const
				: activeRecord(row) ? 'in-progress' as const : 'failed' as const,
		reason: row.reason ?? null,
		startedAtMs: row.dispatchedAtMs ?? null,
		elapsedMs: row.dispatchedAtMs === undefined || row.endedAtMs === undefined ? null : Math.max(0, row.endedAtMs - row.dispatchedAtMs),
		usage, reservationMicrousd: row.reservationMicrousd, exposureMicrousd,
		financialHoldMicrousd: usage.kind === 'proven-no-execution' || (usage.kind === 'complete' && row.closure) ? 0 : exposureMicrousd,
		confirmedBillingMicrousd: null, physicalCalls: null, quiescent: !activeRecord(row),
	};
}

function policyOptions(options: GovernorOptions) {
	return {
		policyPath: options.policyPath, localPolicyPath: options.localPolicyPath,
		defaultLocalPolicyPath: options.defaultLocalPolicyPath, machineLocalPolicyPath: options.machineLocalPolicyPath,
		defaultMachineLocalPolicyPath: options.defaultMachineLocalPolicyPath,
	};
}

export function createImplementationGovernor(options: ImplementationGovernorOptions) {
	return composeImplementationGovernor(options, options.codex && createCodexRuntime(options.codex));
}

// Internal test seam: production callers configure the pinned runtime rather than inject a launcher.
export function composeImplementationGovernor(options: ImplementationGovernorOptions, runtime?: CodexRuntime) {
	const clock = options.now ?? (() => new Date());
	const ledger = new ModelUsageLedger({ stateRoot: options.stateRoot, now: clock });
	const bridge = options.bridge;
	const load = () => loadPolicy(policyOptions(options));
	const writes = () => {
		if (options.ledgerWrites !== 'readers-upgraded') throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED',
			'Implementation ledger writes require the reader-first cutover', { reason: 'reader-cutover' });
	};
	const profileFor = (policy: ReturnType<typeof load>, binding: ImplementationRunBinding): SegmentProfile | undefined =>
		Object.hasOwn(policy.segments?.profiles ?? {}, binding.profile) ? policy.segments?.profiles[binding.profile] : undefined;
	const registered = (ref: ImplementationBindingRef) => {
		const state = ledger.readEnvelope(ref.runId)?.implementation;
		return state?.digest === ref.digest ? state : undefined;
	};
	const validateClosure = (closure: SegmentClosure, lease: TaskSegmentBridgeLease): SegmentClosure => ({
		bridge: validateBridgeAcknowledgement(closure.bridge, lease),
		processDigest: digest(closure.processDigest, 'process closure'),
	});

	async function registerImplementationRun(input: unknown) {
		writes();
		const binding = validateImplementationBinding(structuredClone(input));
		if (await options.authorizeRun(deepFreeze(binding)) !== true) throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED',
			'Run registration is not authorized', { reason: 'implementation-authority' });
		const policy = load();
		const profile = profileFor(policy, binding);
		const apiProfile = Object.hasOwn(policy.profiles, binding.profile) ? policy.profiles[binding.profile] : undefined;
		if (binding.policyDigest !== bindingDigest(policy) ||
			binding.criticProfiles.some(id => !Object.hasOwn(policy.profiles, id) || policy.profiles[id].consumer !== binding.consumer) ||
			(binding.transport === 'cli-segment' ? !profile?.enabled || profile.consumer !== binding.consumer ||
				profile.routeId !== binding.routeId || profile.credentialMode !== binding.credentialMode || profile.runtimeDigest !== binding.runtimeDigest
				: binding.credentialMode !== 'dedicated-api-key' || apiProfile?.consumer !== binding.consumer || !apiProfile.routeIds.includes(binding.routeId) ||
					!policy.routes.some(route => route.id === binding.routeId && route.enabled && route.metered))) {
			throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Implementation run does not match policy', { reason: 'implementation-binding' });
		}
		return registerBinding(ledger, binding, policy);
	}

	function assessImplementationRoute(input: { routeId: string; consumer: string; profile: string }) {
		const policy = load();
		const profile = Object.hasOwn(policy.segments?.profiles ?? {}, input.profile) ? policy.segments?.profiles[input.profile] : undefined;
		const matched = profile?.routeId === input.routeId && profile.consumer === input.consumer;
		let installed: ReturnType<CodexRuntime['assess']> | undefined;
		try {
			if (matched && profile.enabled) {
				runtime?.verifyIsolation?.();
				installed = runtime?.assess();
			}
		} catch {}
		const api = Object.hasOwn(policy.profiles, input.profile) ? policy.profiles[input.profile] : undefined;
		const apiRoute = policy.routes.find(route => route.id === input.routeId);
		if (api?.consumer === input.consumer && api.routeIds.includes(input.routeId) && apiRoute?.enabled && apiRoute.metered) {
			return {
				schemaVersion: '1.0.0' as const, eligible: true, reason: null, transport: 'api-call' as const,
				policyDigest: bindingDigest(policy), policyVersion: policy.schemaVersion,
				capabilities: { edits: ['create-text', 'replace-text'], verification: 'engine-check-id', accounting: 'metered-api' },
				limits: structuredClone(api.limits),
			};
		}
		const reason = !matched || !profile.enabled ? 'route-not-eligible'
			: !installed || !bridge || installed.digest !== profile.runtimeDigest ? 'runtime-unqualified'
				: !installed.credentialAvailable ? 'credentials-unavailable' : null;
		return {
			schemaVersion: '1.0.0' as const, eligible: reason === null, reason, transport: 'cli-segment' as const,
			policyDigest: bindingDigest(policy), policyVersion: policy.schemaVersion,
			runtimeDigest: matched ? profile.runtimeDigest : null,
			capabilities: matched ? { edits: ['create-text', 'replace-text'], verification: 'engine-check-id', accounting: 'estimated-segment-cost' } : null,
			limits: matched ? {
				maxDurationMs: profile.maxDurationMs, maxBridgeCalls: profile.maxBridgeCalls, reservationMicrousd: profile.reservationMicrousd,
				runMaxSegments: profile.runMaxSegments, runMaxDurationMs: profile.runMaxDurationMs, runMaxCostMicrousd: profile.runMaxCostMicrousd,
			} : null,
		};
	}

	async function executeTaskSegment(input: unknown, signal?: AbortSignal) {
		writes();
		let req: TaskSegmentRequest;
		try { req = deepFreeze(requestContract(input)); } catch { return recordImplementationRejection(ledger, 'invalid-request'); }
		const { implementationBindingRef: ref, lease } = req;
		const id = lease.operationId;
		const registration = registered(ref);
		if (!registration || registration.binding.transport !== 'cli-segment' ||
			await options.authorizeTask(registration.binding, req) !== true) {
			return recordImplementationRejection(ledger, 'implementation-authority');
		}
		const { binding } = registration;
		const policy = load();
		const profile = profileFor(policy, binding);
		let installation: ReturnType<CodexRuntime['assess']> | undefined;
		try {
			if (profile?.enabled && !signal?.aborted) {
				runtime?.verifyIsolation?.();
				installation = runtime?.assess();
			}
		} catch {}
		const reason = signal?.aborted ? 'cancelled'
			: !runtime || !bridge || !installation || installation.digest !== binding.runtimeDigest ? 'runtime-unqualified'
				: !installation.credentialAvailable ? 'credentials-unavailable' : undefined;
		let admission: ReturnType<typeof admitSegment>;
		try {
			admission = admitSegment(ledger, {
				ref, lease, inputDigest: bindingDigest(req), deadlineAtMs: req.deadlineAtMs, profile, policy,
				...(reason ? { capabilityDenial: { reason, terminal: reason === 'runtime-unqualified' } } : {}),
			});
		} catch (error) {
			if (error instanceof ModelUsageError && error.metadata.reason === 'implementation-operation-conflict') {
				return recordImplementationRejection(ledger, 'implementation-operation-conflict');
			}
			throw error;
		}
		if (admission.status === 'denied') return { ...admission, runId: ref.runId, operationId: id };
		const view = (row: SegmentRecord) => ({
			...inspectRecord(binding, row, clock().getTime()), ...(row.reason === 'completed' ? { proposal: row.output } : {}),
		});
		if (admission.status === 'recorded') return view(admission.row);
		if (!runtime || !bridge || !profile) throw new Error('Segment admission without runtime');
		const meter = policy.routes.find(route => route.id === profile.pricingApiRouteId);
		if (!meter) throw new Error('Segment admission without rate card');
		const leaseSignal = AbortSignal.timeout(Math.max(0, Math.min(MAX_TIMEOUT, admission.row.deadlineAtMs - clock().getTime())));
		const runSignal = signal ? AbortSignal.any([signal, leaseSignal]) : leaseSignal;
		const gate = (change: (row: SegmentRecord, nowMs: number) => void) => mutateSegment(ledger, ref, id, (row, _, nowMs) => {
			if (runSignal.aborted || row.recoveryRequested || row.closure || row.deadlineAtMs <= nowMs) throw new Error('Segment launch is fenced');
			change(row, nowMs);
		});
		let evidence: Awaited<ReturnType<CodexRuntime['run']>> = {};
		try {
			evidence = await runtime.run({
				request: {
					operationId: id, attemptId: lease.attemptId, prompt: req.prompt, structuredOutputSchema: req.structuredOutputSchema, signal: runSignal,
					usageLimitReached: usage => (estimatePilotCodexTurn(usage, meter.pricing) ?? 0) >= admission.row.reservationMicrousd,
				},
				expectedRuntimeDigest: binding.runtimeDigest,
				model: meter.model, lease, bridge, maxBridgeCalls: profile.maxBridgeCalls,
				recordIdentity: identity => gate(row => {
					if (row.identity) throw new Error('Segment identity is immutable');
					row.identity = validateSegmentProcessIdentity(identity);
				}),
				authorizeDispatch: () => gate((row, nowMs) => {
					if (!row.identity || row.dispatchedAtMs !== undefined) throw new Error('Segment dispatch intent is incomplete or already used');
					row.dispatchedAtMs = nowMs;
				}),
				recordObservation: value => gate(row => {
					if (row.dispatchedAtMs === undefined) throw new Error('Segment not dispatched');
					if (value === null) delete row.observation;
					else {
						const verified = validateSegmentObservation(value);
						row.observation = verified.model ? { ...verified, modelCoverage: 'partial' } : verified;
					}
				}),
			});
		} catch {
			// A supervisor failure never implies that execution or writes stopped.
		}
		let closure: SegmentClosure | undefined;
		let observation: SegmentRecord['observation'];
		try { if (evidence.closure) closure = validateClosure(evidence.closure, lease); } catch {}
		try { if (evidence.observation) observation = validateSegmentObservation(evidence.observation); } catch {}
		const result = evidence.result;
		const row = mutateSegment(ledger, ref, id, (record, state, nowMs) => {
			if (record.endedAtMs !== undefined && !record.recoveryRequested) return;
			if (record.dispatchedAtMs === undefined) observation = undefined;
			let usage: SegmentUsage = record.usage;
			const effectiveClosure = record.closure ?? closure;
			if (effectiveClosure && record.dispatchedAtMs === undefined) usage = { kind: 'proven-no-execution' };
			if (result?.usageAccountingSource === 'codex-turn-usage' && record.dispatchedAtMs !== undefined) {
				const amount = estimatePilotCodexTurn(result.usage, meter.pricing);
				if (amount !== undefined) usage = {
					kind: result.usageCompleteness === 'complete' && observation?.model === meter.model &&
						observation?.modelCoverage === 'complete' ? 'complete' : 'partial',
					estimateMicrousd: amount, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
				};
			}
			record.usage = usage;
			if (observation) record.observation = observation;
			else if (evidence.observation !== undefined) delete record.observation;
			if (effectiveClosure) { record.closure = effectiveClosure; record.endedAtMs ??= nowMs; }
			const overrun = 'estimateMicrousd' in usage && usage.estimateMicrousd > record.reservationMicrousd;
			if (overrun) state.overrun = true;
			record.reason = !effectiveClosure ? 'held' : overrun ? 'overrun'
				: record.recoveryRequested || runSignal.aborted ? 'interrupted'
					: usage.kind === 'proven-no-execution' ? 'not-launched'
						: result?.status === 'failed' && result.outcome === 'malformed-output' ? 'invalid-output'
							: result?.status === 'failed' && result.outcome === 'limit-stop' ? 'limit'
								: result?.status === 'succeeded' && observation && usage.kind === 'complete' &&
									record.closure?.bridge.disposition === 'drained' && matchesSchema(result.output, req.structuredOutputSchema)
									? 'completed' : 'transport';
			if (record.reason === 'completed' && result?.status === 'succeeded') record.output = result.output;
		});
		if (row.closure) evidence.dispose?.();
		return view(row);
	}

	async function inspectImplementationOperation(refInput: unknown, operationInput: unknown) {
		const ref = validateBindingRef(refInput);
		const id = validateOperationId(operationInput);
		if (await options.authorizeRecovery(ref, id) !== true) return null;
		const state = registered(ref);
		if (!state) return null;
		if (Object.hasOwn(state.segments, id)) return inspectRecord(state.binding, state.segments[id], clock().getTime());
		const envelope = ledger.readEnvelope(ref.runId);
		if (envelope && Object.hasOwn(envelope.operations, id)) {
			const op = envelope.operations[id];
			const attempts = envelope.attempts.filter(attempt => attempt.operationId === id);
			return {
				schemaVersion: '1.0.0' as const, runId: ref.runId, operationId: id, transport: 'api-call' as const,
				status: op.state, reason: op.failure?.metadata.reason ?? null,
				requestedRouteId: op.profile === state.binding.profile ? state.binding.routeId : null,
				actualRouteId: op.route?.routeId ?? null,
				attempts: attempts.map(attempt => ({
					attemptId: attempt.attemptId, routeId: attempt.routeId, outcome: attempt.outcome, elapsedMs: attempt.durationMs,
					usageSource: attempt.usageSource, charge: attempt.charge, observedModel: attempt.providerModelVersion ?? null,
				})),
			};
		}
		if (Object.hasOwn(state.denials, id)) {
			const { inputDigest: _digest, ...denial } = state.denials[id];
			return { ...denial, status: 'denied' as const, runId: ref.runId, operationId: id, requestedRouteId: state.binding.routeId, actualRouteId: null };
		}
		return null;
	}

	async function recoverImplementationOperation(refInput: unknown, operationInput: unknown) {
		writes();
		const ref = validateBindingRef(refInput);
		const id = validateOperationId(operationInput);
		if (await options.authorizeRecovery(ref, id) !== true) return null;
		const state = registered(ref);
		if (!state || !Object.hasOwn(state.segments, id)) return null;
		const row = mutateSegment(ledger, ref, id, record => { if (!record.closure) record.recoveryRequested = true; });
		if (row.closure || !runtime || !bridge) return inspectRecord(state.binding, row, clock().getTime());
		let evidence: SegmentClosure | undefined;
		try { evidence = await runtime.recover(row.lease, bridge, row.identity); } catch {}
		let closure: SegmentClosure | undefined;
		try { if (evidence) closure = validateClosure(evidence, row.lease); } catch {}
		if (!closure) return inspectRecord(state.binding, row, clock().getTime());
		const verifiedClosure = closure;
		return inspectRecord(state.binding, mutateSegment(ledger, ref, id, (record, _, nowMs) => {
			if (record.closure) return;
			record.closure = verifiedClosure;
			record.endedAtMs = nowMs;
			record.reason = 'interrupted';
			if (record.dispatchedAtMs === undefined) record.usage = { kind: 'proven-no-execution' };
		}), clock().getTime());
	}

	return Object.freeze({
		registerImplementationRun, assessImplementationRoute, executeTaskSegment, inspectImplementationOperation,
		cancelImplementationOperation: recoverImplementationOperation, recoverImplementationOperation,
	});
}
