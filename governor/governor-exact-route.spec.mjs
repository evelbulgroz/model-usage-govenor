import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeModelAdapter } from '../adapters/fake.ts';
import { addSecondFakeRoute, baseRequest, cleanupTestRoot, enabledFakePolicy } from '../testing/test-support.mjs';
import { run, setup } from '../testing/governor-test-support.mjs';
import { ProviderCircuitBreaker } from './circuit-breaker.ts';

const primary = 'fake-governed';
const secondary = 'fake-secondary';
const ok = { status: 'succeeded', output: { ok: true }, usage: { promptTokens: 1, completionTokens: 1, source: 'provider' } };

function fixture(t, outcomes = [ok], overrides = {}, modifyPolicy = () => {}) {
	const policy = addSecondFakeRoute(enabledFakePolicy());
	modifyPolicy(policy);
	const first = new FakeModelAdapter(primary, outcomes);
	const second = new FakeModelAdapter(secondary, [ok]);
	const context = setup(t.name, {
		policy,
		request: baseRequest({
			routingConstraints: { exactRouteId: primary, preferredRouteIds: [secondary] },
			...overrides,
		}),
		adapters: new Map([[primary, first], [secondary, second]]),
	});
	t.after(() => cleanupTestRoot(context.root));
	return { context, first, second, policy };
}

test('budget pressure cannot replace an unaffordable pin with a free route', async (t) => {
	const { context, first, second } = fixture(t, [ok], {
		requestedLimits: { maxCompletionTokens: 32, maxCostMicrousd: 0 },
	}, policy => {
		const route = policy.routes.find(row => row.id === primary);
		route.pricing.inputMicrousdPerMillionTokens = 1_000_000;
		route.pricing.outputMicrousdPerMillionTokens = 1_000_000;
	});
	await assert.rejects(run(context), error =>
		error.code === 'ERR_COST_BUDGET_EXCEEDED' && error.metadata.routeId === primary);
	assert.equal(first.callCount + second.callCount, 0);
});

test('dispatches only the exact route despite a preference for another route', async (t) => {
	const { context, first, second } = fixture(t);
	const result = await run(context);
	assert.equal(result.route.routeId, primary);
	assert.equal(first.callCount, 1);
	assert.equal(second.callCount, 0);
});

test('never substitutes an unknown or capability/vendor-filtered route', async (t) => {
	const { context, first, second, policy } = fixture(t);
	for (const [routingConstraints, reason] of [
		[{ exactRouteId: 'missing' }, 'route-unknown'],
		[{ exactRouteId: primary, requiredCapabilities: ['unsupported'] }, 'route-not-eligible'],
		[{ exactRouteId: primary, excludedVendors: [policy.routes.find((route) => route.id === primary).canonicalVendor] }, 'route-not-eligible'],
	]) {
		await assert.rejects(run(context, { ...context.request, routingConstraints }), (error) =>
			error.code === 'ERR_ALL_ALLOWED_ROUTES_EXHAUSTED' &&
			error.metadata.routeId === routingConstraints.exactRouteId && error.metadata.reason === reason);
	}
	assert.equal(first.callCount + second.callCount, 0);
});

test('a pinned route in cooldown cannot dispatch and reports its retry time', async (t) => {
	const { context, first, second, policy } = fixture(t);
	const now = () => new Date('2026-12-23T09:00:00Z');
	const circuit = new ProviderCircuitBreaker({ stateRoot: context.stateRoot });
	const provider = policy.routes.find((route) => route.id === primary).provider;
	circuit.recordProviderFailure(provider, 'transport', now().getTime(), 1_000);
	await assert.rejects(run(context, context.request, { now }), (error) =>
		error.metadata.reason === 'circuit-cooldown' && error.metadata.retryAt === '2026-12-23T09:00:01.000Z');
	assert.equal(first.callCount + second.callCount, 0);
	assert.equal((await run(context, context.request, {
		now: () => new Date('2026-12-23T09:00:01Z'),
	})).route.routeId, primary);
});

test('rechecks cooldown before retry and does not fall over to the preferred route', async (t) => {
	const { context, first, second } = fixture(t, [{ status: 'failed', outcome: 'transport' }, ok]);
	const now = () => new Date('2026-12-23T09:00:00Z');
	await assert.rejects(run(context, context.request, { now }), (error) =>
		error.metadata.reason === 'circuit-cooldown' && error.metadata.retryAt === '2026-12-23T09:01:00.000Z');
	assert.equal(first.callCount, 1);
	assert.equal(second.callCount, 0);
});

test('separately reserves policy-permitted same-route attempts', async (t) => {
	const { context, first, second } = fixture(t, [{ status: 'failed', outcome: 'transport' }, ok]);
	const circuitBreaker = new ProviderCircuitBreaker({ stateRoot: context.stateRoot, cooldownMs: 0 });
	const result = await run(context, context.request, { circuitBreaker });
	assert.equal(result.route.routeId, primary);
	assert.equal(result.usageRecordIds.length, 2);
	assert.equal(first.callCount, 2);
	assert.equal(second.callCount, 0);
});

test('malformed output cannot fail over on an exact pin', async (t) => {
	const { context, first, second } = fixture(t, [{ ...ok, output: { notOk: true } }], {
		requestedLimits: { maxCompletionTokens: 32, maxRetriesPerRoute: 0 },
	});
	await assert.rejects(run(context));
	assert.equal(first.callCount, 1);
	assert.equal(second.callCount, 0);
});

test('rejects adding, removing, or changing the pin on a recorded operation', async (t) => {
	const { context, first, second } = fixture(t, [ok, ok]);
	await run(context);
	for (const routingConstraints of [{ exactRouteId: secondary }, { preferredRouteIds: [secondary] }]) {
		await assert.rejects(run(context, { ...context.request, routingConstraints }), /different|mismatch/i);
	}
	const unpinned = baseRequest({ operationId: 'pin-replay-unpinned' });
	await run(context, unpinned);
	await assert.rejects(run(context, { ...unpinned, routingConstraints: { exactRouteId: primary } }), /different|mismatch/i);
	assert.equal(first.callCount, 2);
	assert.equal(second.callCount, 0);
});
