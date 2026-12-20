import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { OpenAICompatibleModelAdapter } from '../adapters/openai-compatible.ts';
import { routeById } from '../testing/live-adapters-test-support.mjs';
import { assessReservation, executeOperation } from './governor.ts';
import { pilotEffectivePolicyHash } from '../governor.ts';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { addSecondFakeRoute, baseRequest, cleanupTestRoot, enabledFakePolicy } from '../testing/test-support.mjs';
import { governOptions, setup } from '../testing/governor-test-support.mjs';
import { measurePilotSmokeApi } from './pilot-smoke-measurement.ts';

const scopeId = 'offline-pilot-api';
const routeId = 'fake-governed';
const criticRoute = 'fake-secondary';
const success = { status: 'succeeded', output: { ok: true }, usage: { promptTokens: 2, completionTokens: 1, source: 'provider' } };

function fixture(t, ceilingMicrousd = 1000, smoke = false) {
	const policy = addSecondFakeRoute(enabledFakePolicy());
	for (const route of policy.routes.filter(({ enabled }) => enabled)) {
		route.metered = true;
		route.pricing.inputMicrousdPerMillionTokens = 1_000_000;
		route.pricing.outputMicrousdPerMillionTokens = 1_000_000;
		route.pricing.effectiveDate = policy.pricingVersion;
		route.pricing.citationUrl = 'https://example.test/fixture-pricing';
	}
	const phase = smoke ? 'smoke' : 'implementation';
	const request = baseRequest({ attribution: { phase } });
	const context = setup('pilot-api', { policy, request });
	t.after(() => cleanupTestRoot(context.root));
	const options = { ...governOptions(context), machineLocalPolicyPath: null };
	const api = { runId: request.runId, phase, profile: request.profile, routeId, mode: 'api-call' };
	const cli = { ...api, runId: 'offline-codex-arm', routeId: 'codex', mode: 'cli-segment' };
	const qa = { ...api, runId: cli.runId, phase: 'qa', routeId: criticRoute };
	const deadlineAtMs = Date.now() + 30_000;
	const ledger = ModelUsageLedger.forPilot({ stateRoot: context.stateRoot });
	const prepared = smoke && measurePilotSmokeApi(fs.readFileSync(context.policyPath), request, routeId);
	const apiReserve = prepared ? prepared.apiReserve : 1;
	const cliOperation = { runId: cli.runId, operationId: 'segment', inputHash: 'a'.repeat(64), estimatedMicrousd: ceilingMicrousd - apiReserve };
	const registrationHash = ledger.register({
		scopeId, deadlineAtMs, ceilingMicrousd, members: smoke ? [api, cli] : [api, cli, qa],
		policyHash: pilotEffectivePolicyHash(options),
		...(prepared && { smokePolicyFileSha256: prepared.policyFileSha256 }),
		...(prepared && { smokeOperations: [
			{ runId: request.runId, operationId: request.operationId, inputHash: prepared.apiInputHash, estimatedMicrousd: apiReserve },
			cliOperation,
		] }),
	});
	const bound = (route = routeId) => ({ ...options, pilotApi: { scopeId, registrationHash, routeId: route } });
	const cliRequest = { ...cli, ...cliOperation, registrationHash, deadlineAtMs };
	return { context, request, bound, options, cliRequest, ledger, qa };
}

test('baseline and critic use ordinary ledgers and the same pilot pool as the Codex arm', async (t) => {
	const { context, request, bound, cliRequest, ledger, qa } = fixture(t);
	const calls = [];
	for (const route of [routeId, criticRoute]) context.adapters.set(route, {
		routeId: route,
		async execute({ operationId }) {
			const read = ledger.inspect(scopeId);
			const last = read.attempts.at(-1);
			assert.equal(last.request.operationId, operationId);
			assert.equal(last.launch.kind, 'api-call');
			assert.ok(read.accounting.heldMicrousd > 0n);
			assert.throws(() => ledger.reserve(scopeId, cliRequest), { code: 'ERR_CONCURRENCY_LIMIT' });
			calls.push(route);
			return success;
		},
	});

	assert.equal((await assessReservation(request, bound())).fits, true);
	assert.equal(ledger.inspect(scopeId).attempts.length, 0);
	assert.equal((await executeOperation(request, bound())).route.routeId, routeId);
	const critic = baseRequest({ runId: qa.runId, profile: qa.profile, attribution: { phase: 'qa' } });
	assert.equal((await executeOperation(critic, bound(criticRoute))).route.routeId, criticRoute);
	assert.deepEqual(calls, [routeId, criticRoute]);
	assert.equal(ledger.inspect(scopeId).accounting.estimatedMicrousd, 6n);
	const ordinary = new ModelUsageLedger({ stateRoot: context.stateRoot });
	assert.equal(ordinary.readEnvelope(qa.runId).attempts.length, 1);
	assert.throws(() => ledger.reserve(scopeId, cliRequest), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	await assert.rejects(executeOperation(request, bound()), { code: 'ERR_OPERATION_IN_PROGRESS' });
	assert.equal(calls.length, 2);
});

test('a failed smoke API response keeps its cost but cannot open Codex even with provider identity metadata', async t => {
	const { context, request, bound, cliRequest, ledger } = fixture(t, 1000, true);
	context.adapters.set(routeId, {
		routeId, async execute() {
			return { ...success, output: [], providerRequestId: 'req_smoke_failure', providerModelVersion: 'gpt-fixture' };
		},
	});
	await assert.rejects(executeOperation(request, bound()), { code: 'ERR_ALL_ALLOWED_ROUTES_EXHAUSTED' });
	const scope = ledger.inspect(scopeId);
	assert.equal(scope.accounting.estimatedMicrousd, 3n);
	assert.equal(scope.accounting.heldMicrousd, 0n);
	assert.equal(scope.attempts[0].modelIdentity, undefined);
	assert.throws(() => ledger.reserve(scopeId, cliRequest), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
});

test('committed-byte measurement matches dispatch and cannot send an unregistered smoke request', async t => {
	const { context, request, bound, options, ledger } = fixture(t, 1000, true);
	const measured = measurePilotSmokeApi(fs.readFileSync(context.policyPath), request, routeId);
	assert.equal(measured.effectivePolicyHash, pilotEffectivePolicyHash(options));
	const unregistered = { ...request, runId: 'unregistered-smoke' };
	await assert.rejects(assessReservation(unregistered, options), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	await assert.rejects(executeOperation(unregistered, options), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.equal(context.adapters.get(routeId).callCount, 0);
	assert.deepEqual(ledger.inspect(scopeId).attempts, []);
	const original = fs.readFileSync(context.policyPath);
	fs.appendFileSync(context.policyPath, '\n');
	assert.equal(pilotEffectivePolicyHash(options), measured.effectivePolicyHash);
	await assert.rejects(assessReservation(request, bound()), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	await assert.rejects(executeOperation(request, bound()), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.equal(context.adapters.get(routeId).callCount, 0);
	assert.deepEqual(ledger.inspect(scopeId).attempts, []);
	fs.writeFileSync(context.policyPath, original);
	await assert.rejects(executeOperation(request, { ...bound(), localPolicyPath: context.policyPath }), {
		code: 'ERR_BUDGET_RESERVATION_DENIED',
	});
	await executeOperation(request, bound());
	const dispatched = ledger.inspect(scopeId).attempts[0].request;
	assert.equal(dispatched.inputHash, measured.apiInputHash);
	assert.equal(dispatched.estimatedMicrousd, measured.apiReserve);
});

test('an active Codex reservation, missing binding, excluded route, or deadline denies API dispatch', async (t) => {
	const { context, request, options, bound, cliRequest, ledger } = fixture(t);
	await assert.rejects(executeOperation(request, options), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	await assert.rejects(assessReservation(request, bound(criticRoute)), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	await assert.rejects(executeOperation({ ...request, routingConstraints: { excludedVendors: ['fake'] } }, bound()), {
		code: 'ERR_ALL_ALLOWED_ROUTES_EXHAUSTED',
	});
	await assert.rejects(executeOperation(request, { ...bound(), now: () => new Date(cliRequest.deadlineAtMs) }), {
		code: 'ERR_OPERATION_TIMEOUT',
	});
	const lease = ledger.reserve(scopeId, cliRequest);
	await assert.rejects(assessReservation(request, bound()), { code: 'ERR_CONCURRENCY_LIMIT' });
	await assert.rejects(executeOperation(request, bound()), { code: 'ERR_CONCURRENCY_LIMIT' });
	assert.equal(context.adapters.get(routeId).callCount, 0);
	ledger.abandonUnlaunched(scopeId, lease.attemptId, 'a'.repeat(64));
	assert.equal((await assessReservation(request, bound())).fits, true);
});

test('ambiguous API transport failure keeps the shared slot and does not retry or fall back', async (t) => {
	const { context, request, bound, cliRequest, ledger } = fixture(t);
	let calls = 0;
	context.adapters.set(routeId, { routeId, async execute() { calls++; return { status: 'failed', outcome: 'transport' }; } });
	context.adapters.set(criticRoute, { routeId: criticRoute, async execute() { assert.fail('Unexpected fallback'); } });
	await assert.rejects(executeOperation(request, bound()), { code: 'ERR_ALL_ALLOWED_ROUTES_EXHAUSTED' });
	assert.equal(calls, 1);
	assert.ok(ledger.inspect(scopeId).accounting.heldMicrousd > 0n);
	assert.throws(() => ledger.reserve(scopeId, cliRequest), { code: 'ERR_CONCURRENCY_LIMIT' });
});

test('ordinary limits still deny dispatch and release the unlaunched shared reservation', async (t) => {
	const { context, request, bound, ledger } = fixture(t);
	const tight = { ...request, requestedLimits: { ...request.requestedLimits, maxCostMicrousd: 1 } };
	await assert.rejects(assessReservation(tight, bound()), { code: 'ERR_COST_BUDGET_EXCEEDED' });
	await assert.rejects(executeOperation(tight, bound()), { code: 'ERR_COST_BUDGET_EXCEEDED' });
	assert.equal(context.adapters.get(routeId).callCount, 0);
	assert.equal(ledger.inspect(scopeId).accounting.committedMicrousd, 0n);
});

test('a completed response without usage releases only the slot, not the money', async (t) => {
	const { context, request, bound, cliRequest, ledger } = fixture(t);
	context.adapters.set(routeId, {
		routeId, async execute() {
			return { status: 'succeeded', output: { ok: true }, providerRequestId: 'req_missing_usage', providerModelVersion: 'gpt-fixture' };
		},
	});
	assert.equal((await executeOperation(request, bound())).status, 'succeeded');
	assert.ok(ledger.inspect(scopeId).accounting.heldMicrousd > 0n);
	assert.equal(ledger.inspect(scopeId).attempts[0].modelIdentity, undefined);
	assert.throws(() => ledger.reserve(scopeId, cliRequest), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
});

test('attaches observed identity without making invalid structured output a successful operation', async (t) => {
	const { context, request, bound, ledger } = fixture(t);
	context.adapters.set(routeId, {
		routeId, async execute() {
			return { ...success, output: [], providerRequestId: 'req_wrong_shape', providerModelVersion: 'gpt-fixture' };
		},
	});
	await assert.rejects(executeOperation({
		...request,
		structuredOutputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
	}, bound()), error => error.code === 'ERR_ALL_ALLOWED_ROUTES_EXHAUSTED' && error.metadata.outcome === 'malformed_output');
	const settled = ledger.inspect(scopeId);
	assert.equal(settled.attempts[0].modelIdentity?.model, 'gpt-fixture');
	assert.equal(settled.accounting.heldMicrousd, 0n);
});

test('pilot API preserves the provider model and request ID on the exact metered operation', async (t) => {
	const { context, request, bound, ledger } = fixture(t);
	const providerModel = 'gpt-6.2-sol-fixture-revision';
	const providerRequestId = 'req_offline_model_observation';
	const route = { ...routeById('openai-compatible-quality'), id: routeId };
	context.adapters.set(routeId, new OpenAICompatibleModelAdapter(route, {
		env: { OPENAI_API_KEY: 'synthetic-only' },
		fetchImpl: async (_url, init) => {
			const sent = JSON.parse(init.body);
			assert.equal(sent.model, route.model);
			assert.equal(sent.reasoning_effort, 'low');
			return Response.json({
				model: providerModel,
				choices: [{ message: { content: '{"ok":true}' } }],
				usage: { prompt_tokens: 2, completion_tokens: 1 },
			}, { headers: { 'x-request-id': providerRequestId } });
		},
	}));
	const result = await executeOperation(request, bound());
	const { attempts: [attempt] } = new ModelUsageLedger({ stateRoot: context.stateRoot }).readEnvelope(request.runId);
	assert.equal(attempt.operationId, result.operationId);
	assert.equal(attempt.providerModelVersion, providerModel);
	assert.equal(attempt.providerRequestId, providerRequestId);
	assert.notEqual(result.route.model, attempt.providerModelVersion);
	const pilot = ledger.inspect(scopeId);
	assert.equal(pilot.attempts[0].request.operationId, result.operationId);
	assert.equal(pilot.attempts[0].usage.kind, 'complete');
	assert.equal(pilot.accounting.heldMicrousd, 0n);
	const [settled] = ModelUsageLedger.forPilot({ stateRoot: context.stateRoot }).inspect(scopeId).attempts;
	assert.equal(settled.request.operationId, result.operationId);
	assert.equal(settled.modelIdentity?.model, providerModel);
	assert.equal(settled.modelIdentity.exchangeCount, 1);
	assert.match(settled.modelIdentity.bindingHash, /^[a-f0-9]{64}$/u);
	assert.match(settled.modelIdentity.transcriptHash, /^[a-f0-9]{64}$/u);
	assert.doesNotMatch(JSON.stringify(settled), new RegExp(providerRequestId, 'u'));
});

test('absent model or request ID does not substitute the requested alias or prevent cost settlement', async (t) => {
	for (const metadata of [{ providerRequestId: 'req_fixture' }, { providerModelVersion: 'gpt-fixture' }, {}]) {
		const { context, request, bound, ledger } = fixture(t);
		context.adapters.set(routeId, { routeId, async execute() { return { ...success, ...metadata }; } });
		await executeOperation(request, bound());
		const recorded = ledger.inspect(scopeId);
		assert.equal(recorded.attempts[0].modelIdentity, undefined);
		assert.equal(recorded.accounting.estimatedMicrousd, 3n);
		assert.equal(recorded.accounting.heldMicrousd, 0n);
	}
});
