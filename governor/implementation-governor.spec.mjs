import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { FakeModelAdapter } from '../adapters/fake.ts';
import { taskSegmentEndpointDigest, taskSegmentLeaseDigest } from '../governor.ts';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { bindingDigest } from '../policy/implementation-contract.ts';
import { validatePolicy } from '../policy/policy-validation.ts';
import { mergeLocalPolicy } from '../policy/policy-local-merge.ts';
import { baseRequest, cleanupTestRoot, enabledFakePolicy, makeTestRoot, writePolicy } from '../testing/test-support.mjs';
import { composeImplementationGovernor } from './implementation-governor.ts';
import { executeOperation } from './governor.ts';

const meterId = 'openai-compatible-quality';
const cliId = 'openai-codex-task';
const runtimeDigest = 'a'.repeat(64);
const digest = 'b'.repeat(64);
const clockStart = Date.parse('2026-12-23T09:00:00Z');
const identity = { bootId: 'aa3717e6-9279-4ade-a2c5-5f39babfa5b1', device: '42', inode: '7', group: 'fixture-cgroup' };
const success = { status: 'succeeded', output: { ok: true }, usage: { promptTokens: 1, completionTokens: 1, source: 'provider' } };
const usage = { inputTokens: 4, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 0 };
const completion = {
	status: 'succeeded', output: { ok: true }, usageAccountingSource: 'codex-turn-usage',
	usageCompleteness: 'complete', quiescence: 'verified', usage,
};

function proof(lease) {
	return {
		processDigest: digest,
		bridge: { schemaVersion: '1.0.0', leaseDigest: bindingDigest(lease), fenceSequence: 1, finalRevision: digest, disposition: 'drained' },
	};
}

function fixture(t, { runner, recover, mutatePolicy, governorOptions, useApi = false, beforeDispatch = false } = {}) {
	const root = makeTestRoot('implementation-governor');
	t.after(() => cleanupTestRoot(root));
	const stateRoot = path.join(root, 'state');
	let time = clockStart;
	const profile = {
		kind: 'cli-segment', accountingMode: 'estimated-segment-cost', enabled: true, consumer: 'agent-sdlc',
		routeId: cliId, pricingApiRouteId: meterId, runtimeDigest, credentialMode: 'dedicated-api-key',
		maxDurationMs: 1000, maxBridgeCalls: 12, reservationMicrousd: 600, runMaxSegments: 3,
		runMaxDurationMs: 3000, runMaxCostMicrousd: 1800,
	};
	const config = enabledFakePolicy();
	const meter = config.routes.find(route => route.id === meterId);
	meter.enabled = useApi;
	config.profiles['fixture-critics'] = structuredClone(config.profiles['agent-sdlc-default']);
	config.profiles['fixture-critics'].routeIds = ['fake-governed'];
	config.schemaVersion = '1.1.0';
	config.segments = {
		accountingMode: 'segmented', instanceMaxSegments: 5, instanceMaxConcurrentSegments: 1,
		profiles: { 'fixture-codex': profile },
	};
	mutatePolicy?.(config);
	const policy = validatePolicy(config);
	const policyPath = writePolicy(root, policy);
	const options = {
		stateRoot, policyPath, now: () => new Date(time),
		localPolicyPath: null, machineLocalPolicyPath: null,
		ledgerWrites: 'readers-upgraded',
		authorizeRun: () => true, authorizeTask: () => true, authorizeRecovery: () => true,
		bridge: { async revokeAndDrain(lease) { return proof(lease).bridge; } },
		...governorOptions,
	};
	const calls = { launches: 0, recoveries: 0 };
	const runtime = {
		assess: () => ({ digest: runtimeDigest, credentialAvailable: true }),
		async run(params) {
			calls.launches += 1;
			params.recordIdentity(identity);
			if (!beforeDispatch) params.authorizeDispatch();
			if (runner) return runner(params);
			return {
				result: completion, closure: proof(params.lease),
				observation: { canonicalVendor: 'openai', model: meter.model, evidenceDigest: digest, modelCoverage: 'complete' },
			};
		},
		async recover(...args) { calls.recoveries += 1; return recover?.(...args); },
	};
	const init = (overrides = {}) => ({
		schemaVersion: '1.0.0', runId: 'fixture-run', consumer: 'agent-sdlc', profile: 'fixture-codex',
		routeId: cliId, transport: 'cli-segment', criticProfiles: ['fixture-critics'], deadlineAtMs: clockStart + 10_000,
		approvalDigest: digest, dataScopeDigest: digest, runtimeDigest, costCeilingMicrousd: 1800,
		policyDigest: bindingDigest(policy), planDigest: digest, baseCommitSha: 'c'.repeat(40),
		credentialMode: 'dedicated-api-key', ...overrides,
	});
	const request = (ref, operationId = 'fixture-op') => ({
		schemaVersion: '1.0.0', implementationBindingRef: ref, prompt: 'fixture prompt, not shared evidence',
		structuredOutputSchema: baseRequest().structuredOutputSchema, phase: 'implementation', deadlineAtMs: clockStart + 9000,
		lease: {
			schemaVersion: '1.0.0', runId: ref.runId, operationId, taskId: 'fixture-task', leaseId: `lease-${operationId}`,
			attemptId: `attempt-${operationId}`, initialRevision: digest, endpointIdentity: digest, recoveryLocator: `local-${operationId}`,
		},
	});
	const makeGovernor = () => composeImplementationGovernor(options, runtime);
	return {
		init, request, calls, stateRoot, policy, makeGovernor, options, meter, governor: makeGovernor(),
		advance: value => { time += value; },
	};
}

test('assesses Codex without ledger writes; local policy cannot enable or widen it', (t) => {
	const { governor, stateRoot, policy } = fixture(t);
	const assessment = governor.assessImplementationRoute({ routeId: cliId, profile: 'fixture-codex', consumer: 'agent-sdlc' });
	assert.equal(assessment.eligible, true);
	assert.deepEqual(assessment.capabilities.edits, ['create-text', 'replace-text']);
	assert.equal(fs.existsSync(stateRoot), false);
	const invalid = structuredClone(policy);
	delete invalid.segments.instanceMaxConcurrentSegments;
	assert.throws(() => validatePolicy(invalid), /required/);
	assert.throws(() => mergeLocalPolicy(policy, { segments: { instanceMaxSegments: 6 } }), error =>
		error.code === 'ERR_LIMIT_ESCALATION_FORBIDDEN');
	assert.equal(mergeLocalPolicy(policy, { segments: { profiles: { 'fixture-codex': { enabled: false } } } }).segments.profiles['fixture-codex'].enabled, false);
});

test('makes binding immutable across restart before admitting a CLI attempt', async (t) => {
	const { init, governor, makeGovernor, request, calls, stateRoot } = fixture(t);
	const binding = init();
	const ref = await governor.registerImplementationRun(binding);
	const fresh = makeGovernor();
	assert.deepEqual(await fresh.registerImplementationRun(binding), ref);
	await assert.rejects(fresh.registerImplementationRun(init({ costCeilingMicrousd: 1900 })), error =>
		error.metadata.reason === 'implementation-binding-conflict');
	await assert.rejects(fresh.registerImplementationRun(init({ routeId: 'other-route' })), error =>
		error.metadata.reason === 'implementation-binding');
	const input = request(ref);
	const result = await fresh.executeTaskSegment(input);
	assert.equal(result.status, 'completed');
	assert.deepEqual(result.proposal, { ok: true });
	assert.equal(result.physicalCalls, null);
	assert.equal(result.confirmedBillingMicrousd, null);
	assert.equal(result.financialHoldMicrousd, 0);
	assert.equal(result.identity.canonicalVendor, 'openai');
	assert.deepEqual(await makeGovernor().executeTaskSegment(input), result);
	assert.equal(calls.launches, 1);
	assert.equal(JSON.stringify(new ModelUsageLedger({ stateRoot }).readEnvelope(ref.runId)).includes(input.prompt), false);
	const inspected = await fresh.inspectImplementationOperation(ref, input.lease.operationId);
	assert.equal(inspected.proposal, undefined);
	assert.deepEqual(inspected.closure, proof(input.lease));
});

test('attaches only to an authorized settled critic history and preserves the original ledger', async (t) => {
	const knownOperations = new Set(['plan-critic']);
	const { governor, init, request, options, stateRoot } = fixture(t, {
		governorOptions: { authorizePriorOperations: (_, operations) =>
			operations.every(operation => knownOperations.has(operation.operationId)) },
	});
	const binding = init();
	const api = new FakeModelAdapter('fake-governed', [success, success, success]);
	const apiOptions = { ...options, adapters: new Map([[api.routeId, api]]) };
	const criticRequest = operationId => baseRequest({ runId: binding.runId, profile: 'fixture-critics', operationId });
	await executeOperation(criticRequest('plan-critic'), apiOptions);
	const ledger = new ModelUsageLedger({ stateRoot });
	const history = ledger.readEnvelope(binding.runId);
	const assessment = governor.assessImplementationRoute({ runId: binding.runId, routeId: cliId,
		profile: binding.profile, consumer: binding.consumer });
	assert.equal(assessment.existingRunDeadlineAtMs, Date.parse(history.runDeadlineAt));
	await assert.rejects(governor.registerImplementationRun({ ...binding, deadlineAtMs: assessment.existingRunDeadlineAtMs + 1 }),
		error => error.metadata.reason === 'implementation-deadline');
	await executeOperation(criticRequest('unrecognized'), apiOptions);
	await assert.rejects(governor.registerImplementationRun(binding), error => error.metadata.reason === 'implementation-history-authority');
	const qualifiedHistory = ledger.readEnvelope(binding.runId);
	assert.equal(qualifiedHistory.schemaVersion, '1.2.0');
	assert.equal(qualifiedHistory.implementation, undefined);
	knownOperations.add('unrecognized');
	const ref = await governor.registerImplementationRun(binding);
	const { implementation, ...prior } = ledger.readEnvelope(binding.runId);
	assert.equal(implementation.digest, ref.digest);
	assert.deepEqual(prior, { ...qualifiedHistory, schemaVersion: '1.3.0' });
	assert.equal((await governor.executeTaskSegment(request(ref, 'plan-critic'))).reason, 'implementation-operation-conflict');
	assert.equal((await governor.executeTaskSegment(request(ref))).status, 'completed');
	const reviewer = await executeOperation(criticRequest('ordinary-reviewer'), { ...apiOptions, authorizeImplementationApi: () => true });
	assert.equal(reviewer.route.routeId, api.routeId);
});

test('rejects a history change while trusted approval is pending', async (t) => {
	let enter, release;
	const entered = new Promise(resolve => { enter = resolve; });
	const released = new Promise(resolve => { release = resolve; });
	const { governor, init, options, stateRoot } = fixture(t, {
		governorOptions: { async authorizePriorOperations() { enter(); await released; return true; } },
	});
	const binding = init();
	const api = new FakeModelAdapter('fake-governed', [success, success]);
	const apiOptions = { ...options, adapters: new Map([[api.routeId, api]]) };
	const criticRequest = operationId => baseRequest({ runId: binding.runId, profile: 'fixture-critics', operationId });
	await executeOperation(criticRequest('plan-critic'), apiOptions);
	const registration = assert.rejects(governor.registerImplementationRun(binding),
		error => error.metadata.reason === 'implementation-history-changed');
	await entered;
	try { await executeOperation(criticRequest('racing-critic'), apiOptions); } finally { release(); }
	await registration;
	assert.equal(new ModelUsageLedger({ stateRoot }).readEnvelope(binding.runId).schemaVersion, '1.2.0');
});

test('public bridge digests reproduce the canonical cross-process values', () => {
	assert.equal(taskSegmentEndpointDigest('http://127.0.0.1:3210/tools'),
		'e203bb6f563b613fe118577fd603ba99e2e592998789c24c40af39885f6da0b9');
	assert.equal(taskSegmentLeaseDigest({
		taskId: 'task-a', schemaVersion: '1.0.0', runId: 'run-a', recoveryLocator: 'state-a', operationId: 'op-a',
		leaseId: 'lease-a', initialRevision: digest, endpointIdentity: runtimeDigest, attemptId: 'attempt-a',
	}), '13c8eca9cafb5a0c85531bc4f8f5355a2fed41310fb532c4c07acce7e344b85e');
});

test('keeps fenced CLI segments out of API concurrency and retries a busy denial after recovery', async (t) => {
	let resume;
	let dispatched;
	const started = new Promise(resolve => { dispatched = resolve; });
	const { governor, makeGovernor, init, request, calls, options, advance, meter } = fixture(t, {
		runner: async ({ lease, recordObservation }) => {
			if (lease.operationId !== 'fixture-op') return { closure: proof(lease) };
			recordObservation({ canonicalVendor: 'openai', model: meter.model, evidenceDigest: digest, modelCoverage: 'complete' });
			dispatched();
			await new Promise(resolve => { resume = resolve; });
			return {};
		},
		recover: lease => proof(lease),
	});
	const ref = await governor.registerImplementationRun(init());
	const live = governor.executeTaskSegment(request(ref));
	await started;
	const next = request(ref, 'next-op');
	try {
		advance(1500);
		assert.equal((await makeGovernor().executeTaskSegment(next)).reason, 'segment-busy');
		const api = new FakeModelAdapter('fake-governed', [success]);
		const result = await executeOperation(baseRequest({ runId: ref.runId, profile: 'fixture-critics' }), {
			...options, authorizeImplementationApi: () => true, adapters: new Map([[api.routeId, api]]),
		});
		assert.equal(result.route.routeId, api.routeId);
		assert.equal(calls.launches, 1);
		const recovered = await makeGovernor().recoverImplementationOperation(ref, 'fixture-op');
		assert.equal(recovered.quiescent, true);
		assert.equal(recovered.financialHoldMicrousd, 600);
		assert.deepEqual(recovered.identity, {
			canonicalVendor: 'openai', model: meter.model, evidenceDigest: digest, modelCoverage: 'partial',
		});
		const retried = await makeGovernor().executeTaskSegment(next);
		assert.equal(retried.status, 'failed');
		assert.equal(calls.launches, 2);
	} finally { resume(); await live; }
});

test('does not use missing authority or a mismatched reference to claim an operation ID', async (t) => {
	const { governor, init, request, calls, stateRoot } = fixture(t);
	const ref = await governor.registerImplementationRun(init());
	const input = request(ref);
	const reply = await governor.executeTaskSegment({ ...input, implementationBindingRef: { ...ref, digest: 'c'.repeat(64) } });
	assert.equal(reply.status, 'rejected');
	assert.equal(calls.launches, 0);
	const journal = JSON.parse(fs.readFileSync(path.join(stateRoot, 'implementation-rejections.json')));
	assert.equal(journal[0].rejectionId, reply.rejectionId);
	assert.equal(JSON.stringify(journal).includes(input.prompt), false);
	assert.equal((await governor.executeTaskSegment(input)).status, 'completed');
	assert.equal(calls.launches, 1);
});

test('racing workers reserve only one live segment in a shared run', async (t) => {
	const { governor, init, request, stateRoot, policy } = fixture(t);
	const ref = await governor.registerImplementationRun(init());
	const run = promisify(execFile);
	const ledgerUrl = new URL('../ledger/ledger.ts', import.meta.url).href;
	const admissionUrl = new URL('../ledger/implementation-ledger.ts', import.meta.url).href;
	const child = async operationId => {
		const lease = request(ref, operationId).lease;
		const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
			const [ledgerUrl, admissionUrl, input] = process.argv.slice(1);
			const { ModelUsageLedger } = await import(ledgerUrl);
			const { admitSegment } = await import(admissionUrl);
			const { stateRoot, now, ...params } = JSON.parse(input);
			const result = admitSegment(new ModelUsageLedger({ stateRoot, now: () => new Date(now) }), params);
			console.log(result.status);
		`, ledgerUrl, admissionUrl, JSON.stringify({
			ref, lease, stateRoot, now: clockStart, inputDigest: bindingDigest(lease), deadlineAtMs: clockStart + 10_000,
			policy, profile: policy.segments.profiles['fixture-codex'],
		})]);
		return stdout.trim();
	};
	assert.deepEqual((await Promise.all([child('left'), child('right')])).sort(), ['admitted', 'denied']);
});

test('requires a bound drain receipt even when the process side says it stopped', async (t) => {
	const { governor, init, request } = fixture(t, {
		runner: () => ({}),
		recover: lease => ({
			...proof(lease),
			bridge: { ...proof(lease).bridge, leaseDigest: digest },
		}),
	});
	const ref = await governor.registerImplementationRun(init());
	await governor.executeTaskSegment(request(ref));
	const recovery = await governor.recoverImplementationOperation(ref, 'fixture-op');
	assert.equal(recovery.status, 'held');
	assert.equal(recovery.quiescent, false);
	assert.equal(recovery.financialHoldMicrousd, 600);
});

test('recovering a journaled pre-dispatch container proves non-execution even after launch is disabled', async (t) => {
	const { governor, init, request, calls, stateRoot, policy, options } = fixture(t, {
		beforeDispatch: true,
		runner: () => ({}),
	});
	const notUpgraded = composeImplementationGovernor({ ...options, ledgerWrites: undefined });
	await assert.rejects(notUpgraded.registerImplementationRun(init()), error => error.metadata.reason === 'reader-cutover');
	assert.equal(fs.existsSync(stateRoot), false);

	const ref = await governor.registerImplementationRun(init());
	const input = request(ref);
	const held = await governor.executeTaskSegment(input);
	assert.equal(held.status, 'held');
	assert.equal(held.actualRouteId, null);
	assert.equal(held.financialHoldMicrousd, 600);

	const disabled = structuredClone(policy);
	disabled.segments.profiles['fixture-codex'].enabled = false;
	const localRoot = makeTestRoot('disabled-segments');
	t.after(() => cleanupTestRoot(localRoot));
	const fresh = composeImplementationGovernor({
		...options, policyPath: writePolicy(localRoot, disabled),
	}, {
		async recover(lease, _, container) {
			assert.deepEqual(container, identity);
			return proof(lease);
		},
	});
	const recovered = await fresh.recoverImplementationOperation(ref, input.lease.operationId);
	assert.equal(recovered.quiescent, true);
	assert.equal(recovered.usage.kind, 'proven-no-execution');
	assert.equal(recovered.financialHoldMicrousd, 0);
	assert.deepEqual(await fresh.executeTaskSegment(input), recovered);
	assert.equal((await fresh.executeTaskSegment(request(ref, 'disabled-op'))).status, 'denied');
	assert.equal(calls.launches, 1);
});

test('latches a complete overrun and keeps the full estimate', async (t) => {
	const { governor, init, request, meter, calls } = fixture(t, {
		runner: ({ lease }) => ({
			result: { ...completion, usage: { ...usage, inputTokens: 1_000_000, outputTokens: 100_000 } },
			closure: proof(lease),
			observation: { canonicalVendor: 'openai', model: meter.model, evidenceDigest: digest, modelCoverage: 'complete' },
		}),
	});
	const ref = await governor.registerImplementationRun(init());
	const result = await governor.executeTaskSegment(request(ref));
	assert.equal(result.reason, 'overrun');
	assert.ok(result.exposureMicrousd > 600);
	assert.equal((await governor.executeTaskSegment(request(ref, 'after-overrun'))).reason, 'implementation-overrun');
	assert.equal(calls.launches, 1);
});

test('requires a registered API binding and enforces the ceiling under ordinary API admission', async (t) => {
	const { governor, init, options } = fixture(t, { useApi: true });
	const assessment = governor.assessImplementationRoute({ consumer: 'agent-sdlc', profile: 'agent-sdlc-default', routeId: meterId });
	const binding = init({
		profile: 'agent-sdlc-default', routeId: meterId, transport: 'api-call', costCeilingMicrousd: 1,
		runtimeDigest: assessment.runtimeDigest,
	});
	assert.equal(assessment.transport, 'api-call');
	await assert.rejects(governor.registerImplementationRun({ ...binding, runtimeDigest: digest }),
		error => error.metadata.reason === 'implementation-binding');
	const ref = await governor.registerImplementationRun(binding);
	const req = baseRequest({ runId: ref.runId, routingConstraints: { exactRouteId: meterId } });
	const adapter = new FakeModelAdapter(meterId, [success]);
	const apiOptions = { ...options, authorizeImplementationApi: () => true, adapters: new Map([[meterId, adapter]]) };
	await assert.rejects(executeOperation(req, apiOptions), error => error.metadata.reason === 'implementation-binding');
	await assert.rejects(executeOperation({
		...req, implementationBindingRef: ref, implementationAttempt: {
			taskId: 'fixture-task', attemptId: 'fixture-attempt', candidateRevision: digest,
			phase: 'implementation', deadlineAtMs: clockStart + 9000,
		},
	}, apiOptions), error => error.metadata.reason === 'implementation-ceiling');
	assert.equal(adapter.callCount, 0);
});
