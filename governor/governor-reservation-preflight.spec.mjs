import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { assessReservation, executeOperation } from './governor.ts';
import { createImplementationGovernor } from '../governor.ts';
import { normalizedOperationInput, operationInputHash } from '../policy/policy.ts';
import { calculateReservationPrice } from '../routing/pricing.ts';
import { estimatePromptTokens } from '../routing/tokenizer.ts';
import { FakeModelAdapter } from '../adapters/fake.ts';
import { addSecondFakeRoute, baseRequest, cleanupTestRoot, enabledFakePolicy } from '../testing/test-support.mjs';
import { setup, run, governOptions } from '../testing/governor-test-support.mjs';

test('assessReservation on a run with no ledger writes no reservation', async () => {
	const context = setup('governor-assess-empty-ledger');
	try {
		const decision = await assessReservation(context.request, governOptions(context));
		assert.equal(decision.fits, true);
		assert.equal(context.adapters.get('fake-governed').callCount, 0);
		assert.equal(
			fs.existsSync(path.join(context.stateRoot, 'runs', `${context.request.runId}.json`)),
			false,
		);
	} finally {
		cleanupTestRoot(context.root);
	}
});

test('registered API assessment checks the exact request without granting dispatch or writing a reservation', async t => {
	const routeId = 'openai-compatible-quality';
	const policy = enabledFakePolicy();
	policy.routes.find(route => route.id === routeId).enabled = true;
	policy.profiles['fixture-review'] = {
		...policy.profiles['agent-sdlc-default'], routeIds: ['fake-governed'],
	};
	const context = setup('registered-api-assessment', {
		policy, adapters: new Map([[routeId, new FakeModelAdapter(routeId, [{
			status: 'succeeded', output: { ok: true }, usage: { promptTokens: 2, completionTokens: 1, source: 'provider' },
		}])]]),
	});
	t.after(() => cleanupTestRoot(context.root));
	const time = Date.parse('2026-12-23T09:00:00Z');
	const options = { ...governOptions(context), now: () => new Date(time), machineLocalPolicyPath: null };
	const governor = createImplementationGovernor({
		...options, ledgerWrites: 'readers-upgraded', authorizeRun: () => true,
		authorizeTask: () => false, authorizeRecovery: () => false,
	});
	const { runId, consumer, profile } = context.request;
	const { policyDigest, runtimeDigest } = governor.assessImplementationRoute({ runId, consumer, profile, routeId });
	const digest = 'a'.repeat(64);
	const ref = await governor.registerImplementationRun({
		schemaVersion: '1.0.0', runId, consumer, profile, routeId, transport: 'api-call',
		criticProfiles: ['fixture-review'], deadlineAtMs: time + 10_000, costCeilingMicrousd: 100_000,
		runtimeDigest, policyDigest, approvalDigest: digest, dataScopeDigest: digest, planDigest: digest,
		baseCommitSha: 'b'.repeat(40), credentialMode: 'dedicated-api-key',
	});
	const request = {
		...context.request, routingConstraints: { exactRouteId: routeId }, implementationBindingRef: ref,
		implementationAttempt: { taskId: 'task', attemptId: 'attempt-one', candidateRevision: digest,
			phase: 'implementation', deadlineAtMs: time + 9_000 },
	};
	const exact = candidate => operationInputHash(candidate) === operationInputHash(normalizedOperationInput(request));
	const assessOnly = { ...options, authorizeImplementationApiAssessment: exact };
	const denied = error => error.metadata?.reason === 'implementation-authority';
	const ledgerPath = path.join(context.stateRoot, 'runs', `${runId}.json`);
	const before = fs.readFileSync(ledgerPath, 'utf8');
	assert.equal((await assessReservation(request, assessOnly)).fits, true);
	await assert.rejects(assessReservation({ ...request, prompt: 'Different prompt.' }, assessOnly), denied);
	await assert.rejects(executeOperation(request, assessOnly), denied);
	await assert.rejects(assessReservation(request, options), denied);
	await assert.rejects(assessReservation(request, {
		...assessOnly, authorizeImplementationApiAssessment: () => false, authorizeImplementationApi: exact,
	}), denied);
	assert.equal((await assessReservation(request, { ...options, authorizeImplementationApi: exact })).fits, true);
	assert.equal(fs.readFileSync(ledgerPath, 'utf8'), before);
	assert.equal(context.adapters.get(routeId).callCount, 0);

	const result = await executeOperation(request, {
		...assessOnly, authorizeImplementationApiAssessment: () => assert.fail('assessment is not execution authority'),
		authorizeImplementationApi: exact,
	});
	assert.equal(result.status, 'succeeded');
	assert.equal(context.adapters.get(routeId).callCount, 1);
});

test('a route selectRoutes drops is not a ceiling the preflight requires', async () => {
	const policy = addSecondFakeRoute(enabledFakePolicy());
	const tight = policy.routes.find((route) => route.id === 'fake-governed');
	const kept = policy.routes.find((route) => route.id === 'fake-secondary');
	tight.qualityTier = 1;
	tight.limits.maxTotalTokens = 1;
	kept.qualityTier = 3;
	const request = baseRequest({
		routingConstraints: {
			requiredCapabilities: ['structured-output'],
			minQualityTier: 3,
		},
	});
	const context = setup('governor-assess-dropped-route', { policy, request });
	try {
		const decision = await assessReservation(request, governOptions(context));
		assert.equal(decision.fits, true);
		assert.equal(context.adapters.get('fake-governed').callCount, 0);
		assert.equal(
			fs.existsSync(path.join(context.stateRoot, 'runs', `${request.runId}.json`)),
			false,
		);
	} finally {
		cleanupTestRoot(context.root);
	}
});

test('a blocked prompt reserves the 5-minute cache write and forwards the blocks', async () => {
	const policy = enabledFakePolicy();
	const route = policy.routes.find((item) => item.id === 'fake-governed');
	Object.assign(route.pricing, {
		inputMicrousdPerMillionTokens: 2_000_000,
		outputMicrousdPerMillionTokens: 0,
		cacheReadMicrousdPerMillionTokens: 100_000,
		cacheWrite5mMicrousdPerMillionTokens: 2_500_000,
	});
	const prompt = 'task\ntool result';
	const promptBlocks = ['task', 'tool result'];
	const request = baseRequest({ prompt, promptBlocks, promptCacheBreakpoint: 0 });
	let seen;
	let seenBreakpoint;
	const adapter = new FakeModelAdapter('fake-governed', [
		{
			onCall(adapterRequest) {
				seen = adapterRequest.promptBlocks;
				seenBreakpoint = adapterRequest.promptCacheBreakpoint;
			},
			result: {
				status: 'succeeded',
				output: { ok: true },
				usage: {
					promptTokens: 0,
					cacheWriteTokens: 10,
					completionTokens: 1,
					source: 'provider',
				},
			},
		},
	]);
	const context = setup('governor-cache-reservation', {
		policy,
		request,
		adapters: new Map([['fake-governed', adapter]]),
	});
	try {
		const result = await run(context);
		assert.equal(result.status, 'succeeded');
		assert.deepEqual(seen, promptBlocks);
		assert.equal(seenBreakpoint, 0);
		const envelope = JSON.parse(
			fs.readFileSync(path.join(context.stateRoot, 'runs', `${request.runId}.json`), 'utf8'),
		);
		const estimate = estimatePromptTokens({
			prompt,
			structuredOutputSchema: request.structuredOutputSchema,
			routeFraming: route.framing,
		});
		const reserved = calculateReservationPrice({
			promptTokens: estimate.promptTokens,
			completionTokens: request.requestedLimits.maxCompletionTokens,
			pricing: route.pricing,
			cacheWriteEligible: true,
		});
		const base = calculateReservationPrice({
			promptTokens: estimate.promptTokens,
			completionTokens: request.requestedLimits.maxCompletionTokens,
			pricing: route.pricing,
			cacheWriteEligible: false,
		});
		assert.equal(envelope.attempts[0].reservationCharge.costMicrousd, reserved.costMicrousd);
		assert.ok(reserved.costMicrousd > base.costMicrousd);
		assert.equal(envelope.attempts[0].charge.promptTokens, 10);
		assert.equal(envelope.attempts[0].charge.costMicrousd, 25);
	} finally {
		cleanupTestRoot(context.root);
	}
});
