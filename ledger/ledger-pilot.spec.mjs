import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cleanupTestRoot } from '../testing/test-support.mjs';
import { ModelUsageLedger } from './ledger.ts';

const hash = (symbol) => symbol.repeat(64);
const scopeId = 'pilot-scope';
const implementation = {
	runId: 'cli-arm', phase: 'implementation', profile: 'codex-pilot', routeId: 'codex-pilot', mode: 'cli-segment',
};
const review = {
	runId: 'api-arm', phase: 'qa', profile: 'pilot-critic', routeId: 'critic-route', mode: 'api-call',
};
const cgroup = {
	kind: 'cli-segment', bootId: '3ea23ed2-874b-4157-a8c0-90906ba4453d',
	cgroupPath: 'pilot/attempt-1', inode: '9123', device: '42',
};

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'governor-pilot-'));
	t.after(() => cleanupTestRoot(root));
	let now = 0;
	const options = { stateRoot: root, now: () => new Date(now) };
	const ledger = ModelUsageLedger.forPilot(options);
	const grant = { scopeId, policyHash: hash('a'), ceilingMicrousd: 100, members: [implementation, review] };
	const registrationHash = ledger.register(grant);
	const input = (member = implementation, overrides = {}) => ({
		...member, registrationHash, operationId: 'test-operation', inputHash: hash('b'),
		estimatedMicrousd: 60, deadlineAtMs: 1000, ...overrides,
	});
	return { root, options, ledger, grant, registrationHash, input, advance: (value) => { now = value; } };
}

test('assesses without writes and rejects absent, expanded or mismatched membership', (t) => {
	const { ledger, grant, registrationHash, input, root } = fixture(t);
	const file = path.join(root, 'pilot-scopes', `${scopeId}.json`);
	const before = fs.readFileSync(file, 'utf8');
	assert.deepEqual(ledger.assess(scopeId, input()), { status: 'available' });
	assert.equal(fs.readFileSync(file, 'utf8'), before);
	assert.equal(ledger.register(grant), registrationHash);
	assert.throws(() => ledger.register({ ...grant, ceilingMicrousd: 101 }), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.throws(() => ledger.register({ ...grant, scopeId: 'other-pilot' }), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	for (const request of [
		input(implementation, { registrationHash: hash('c') }),
		input(review, { routeId: 'not-approved' }),
		input(review, { phase: 'planning' }),
	]) {
		assert.throws(() => ledger.reserve(scopeId, request), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	}
	assert.throws(() => ledger.assess('absent', input()), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.throws(() => ledger.reserve(scopeId, input(review, { estimatedMicrousd: 0 })), TypeError);
});

test('independent phase ceilings protect each arm and its QA from another phase spending its allowance', t => {
	const { ledger, grant, input } = fixture(t);
	const scopeId = 'phase-pilot';
	const cli = { ...implementation, runId: 'budget-cli' };
	const apiQa = { ...review, runId: 'budget-api' };
	const qa = { ...review, runId: cli.runId };
	const api = { ...implementation, runId: apiQa.runId, mode: 'api-call' };
	const members = [cli, qa, api, apiQa];
	const phaseCeilings = members.map(({ runId, phase }, index) => ({ runId, phase, ceilingMicrousd: [45, 5, 40, 10][index] }));
	const registrationHash = ledger.register({ ...grant, scopeId, members, phaseCeilings });
	const req = (member, estimate, operationId) => input(member, { estimatedMicrousd: estimate, registrationHash, operationId });
	const denied = { code: 'ERR_BUDGET_RESERVATION_DENIED' };
	assert.throws(() => ledger.reserve(scopeId, req(api, 41, 'too-much')), denied);
	const lease = ledger.reserve(scopeId, req(api, 40, 'api-operation'));
	const intent = ledger.beginLaunch(scopeId, lease, { kind: 'api-call' });
	ledger.settleQuiescent(scopeId, lease, intent, hash('d'), { kind: 'complete', estimatedMicrousd: 40 });
	assert.throws(() => ledger.assess(scopeId, req(api, 1, 'another')), denied);
	assert.equal(ledger.assess(scopeId, req(apiQa, 10, 'api-qa')).status, 'available');
	assert.equal(ledger.assess(scopeId, req(cli, 45, 'codex-operation')).status, 'available');
	assert.throws(() => ledger.register({ ...grant, scopeId: 'invalid-phase', members, phaseCeilings: phaseCeilings.slice(1) }), TypeError);
});

test('smoke admission binds both operations and only opens Codex after exact API identity evidence', (t) => {
	const { ledger, options } = fixture(t);
	const scope = 'exact-smoke-scope';
	const api = { ...review, phase: 'smoke', runId: 'smoke-api' };
	const codex = { ...implementation, phase: 'smoke', runId: 'smoke-codex' };
	const deadlineAtMs = 1000;
	const smokeOperations = [
		{ runId: api.runId, operationId: 'probe-api', inputHash: hash('b'), estimatedMicrousd: 40 },
		{ runId: codex.runId, operationId: 'probe-codex', inputHash: hash('c'), estimatedMicrousd: 60 },
	];
	const registrationHash = ledger.register({
		scopeId: scope, policyHash: hash('a'), smokePolicyFileSha256: hash('f'),
		ceilingMicrousd: 100, deadlineAtMs, members: [api, codex], smokeOperations,
	});
	const first = { ...api, ...smokeOperations[0], deadlineAtMs, registrationHash };
	const second = { ...codex, ...smokeOperations[1], deadlineAtMs, registrationHash };
	const denied = { code: 'ERR_BUDGET_RESERVATION_DENIED' };
	for (const change of [{ operationId: 'extra' }, { inputHash: hash('f') }, { estimatedMicrousd: 39 }, { deadlineAtMs: 999 }]) {
		assert.throws(() => ledger.reserve(scope, { ...first, ...change }), denied);
	}
	assert.throws(() => ledger.reserve(scope, second), denied);
	assert.deepEqual(ledger.inspect(scope).attempts, []);
	const lease = ledger.reserve(scope, first);
	const intent = ledger.beginLaunch(scope, lease, { kind: 'api-call' });
	assert.throws(() => ledger.reserve(scope, second), { code: 'ERR_CONCURRENCY_LIMIT' });
	ledger.settleQuiescent(scope, lease, intent, hash('d'), { kind: 'complete', estimatedMicrousd: 10 }, {
		model: 'fixture-revision', exchangeCount: 1, transcriptHash: hash('e'),
	});
	const reopened = ModelUsageLedger.forPilot(options);
	assert.deepEqual(reopened.assess(scope, second), { status: 'available' });
	assert.throws(() => reopened.reserve(scope, { ...second, operationId: 'another-probe' }), denied);
	assert.equal(reopened.reserve(scope, first).status, 'existing');
});

test('a fresh pair claim rejects another opener even before the first reservation', (t) => {
	const { ledger, options, grant } = fixture(t);
	const fresh = { ...grant, scopeId: 'fresh-pair', members: [{ ...implementation, runId: 'fresh-run' }] };
	ledger.register(fresh, { requireFresh: true });
	const restarted = ModelUsageLedger.forPilot(options);
	assert.throws(() => restarted.register(fresh, { requireFresh: true }), { code: 'ERR_OPERATION_IN_PROGRESS' });
	assert.deepEqual(restarted.inspect(fresh.scopeId).attempts, []);
});

test('persists the observed launch and first quiescence time, never release or replay time', t => {
	const { ledger, options, input, advance } = fixture(t);
	const request = input(review);
	const lease = ledger.reserve(scopeId, request);
	assert.equal(ledger.inspect(scopeId).attempts[0].timing, undefined);
	advance(10);
	const launch = ledger.beginLaunch(scopeId, lease, { kind: 'api-call' });
	advance(25);
	const charge = { kind: 'complete', estimatedMicrousd: 5 };
	ledger.settleQuiescent(scopeId, lease, launch, hash('e'), charge);
	advance(40);
	ledger.settleQuiescent(scopeId, lease, launch, hash('e'), charge);
	assert.deepEqual(ModelUsageLedger.forPilot(options).inspect(scopeId).attempts[0].timing,
		{ startedAtMs: 10, finishedAtMs: 25 });
});

test('a clock rollback does not block quiescence or invent a finish time', t => {
	const { ledger, input, advance } = fixture(t);
	const lease = ledger.reserve(scopeId, input(review));
	advance(10);
	const launch = ledger.beginLaunch(scopeId, lease, { kind: 'api-call' });
	advance(8);
	ledger.settleQuiescent(scopeId, lease, launch, hash('e'), { kind: 'complete', estimatedMicrousd: 5 });
	const settled = ledger.inspect(scopeId);
	assert.equal(settled.accounting.heldMicrousd, 0n);
	assert.deepEqual(settled.attempts[0].timing, { startedAtMs: 10 });
	assert.equal(settled.attempts[0].quiescenceHash, hash('e'));
});

test('only the lease owner can journal launch and replay cannot claim a second lease', (t) => {
	const { ledger, input, root } = fixture(t);
	const lease = ledger.reserve(scopeId, input());
	assert.equal(ledger.inspect(scopeId).accounting.reservedMicrousd, 60n);
	assert.throws(() => ledger.beginLaunch(scopeId, { ...lease, ownerToken: 'wrong' }, cgroup), {
		code: 'ERR_OPERATION_IN_PROGRESS',
	});
	const intent = ledger.beginLaunch(scopeId, lease, cgroup);
	assert.match(intent, /^[a-f0-9]{64}$/);
	ledger.recordProcess(scopeId, lease, { pid: 1234, startTicks: '98310' });
	assert.throws(() => ledger.recordProcess(scopeId, lease, { pid: 1234, startTicks: '98311' }), {
		code: 'ERR_USAGE_RECONCILIATION_FAILED',
	});
	assert.throws(() => ledger.beginLaunch(scopeId, lease, cgroup), { code: 'ERR_OPERATION_IN_PROGRESS' });
	assert.deepEqual(ledger.reserve(scopeId, input()), { status: 'existing', active: true, attemptId: lease.attemptId });
	assert.throws(() => ledger.reserve(scopeId, input(implementation, { inputHash: hash('c') })), {
		code: 'ERR_OPERATION_ID_REUSED',
	});
	assert.doesNotMatch(fs.readFileSync(path.join(root, 'pilot-scopes', `${scopeId}.json`), 'utf8'), new RegExp(lease.ownerToken));
});

test('crash before PID journaling leaves capacity held until bound quiescence and does not refund spend', (t) => {
	const { ledger, options, input, advance } = fixture(t);
	const lease = ledger.reserve(scopeId, input());
	const intent = ledger.beginLaunch(scopeId, lease, cgroup);
	advance(2000);
	const restarted = ModelUsageLedger.forPilot(options);
	const critic = input(review, { estimatedMicrousd: 41, deadlineAtMs: 3000 });
	assert.throws(() => restarted.abandonUnlaunched(scopeId, lease.attemptId, hash('d')), {
		code: 'ERR_USAGE_RECONCILIATION_FAILED',
	});
	assert.throws(() => restarted.reserve(scopeId, critic), { code: 'ERR_CONCURRENCY_LIMIT' });
	assert.throws(() => restarted.recordQuiescence(scopeId, lease.attemptId, hash('c'), hash('d')), {
		code: 'ERR_USAGE_RECONCILIATION_FAILED',
	});
	restarted.recordQuiescence(scopeId, lease.attemptId, intent, hash('d'));
	assert.throws(() => restarted.reserve(scopeId, critic), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.equal(restarted.inspect(scopeId).accounting.heldMicrousd, 60n);
	const evidence = { kind: 'complete', estimatedMicrousd: 59 };
	restarted.reconcileRecoveredUsage(scopeId, lease.attemptId, intent, evidence);
	restarted.reconcileRecoveredUsage(scopeId, lease.attemptId, intent, evidence);
	const criticLease = restarted.reserve(scopeId, critic);
	assert.equal(restarted.inspect(scopeId).accounting.committedMicrousd, 100n);
	assert.equal(restarted.inspect(scopeId).accounting.estimatedMicrousd, 59n);
	assert.ok(criticLease.ownerToken);
});

test('persists model identity with the original journaled CLI operation and rejects reassignment', (t) => {
	const { ledger, options, input, root } = fixture(t);
	const observation = { model: 'provider-reported', transcriptHash: hash('c'), exchangeCount: 2 };
	const charge = { kind: 'complete', estimatedMicrousd: 20 };
	const first = ledger.reserve(scopeId, input());
	const intent = ledger.beginLaunch(scopeId, first, cgroup);
	assert.throws(() => ledger.settleQuiescent(scopeId, first, intent, hash('d'), charge, observation), TypeError);
	assert.equal(ledger.inspect(scopeId).accounting.heldMicrousd, 60n);
	ledger.recordProcess(scopeId, first, { pid: 1234, startTicks: '98310' });
	ledger.settleQuiescent(scopeId, first, intent, hash('d'), charge, observation);
	const reopened = ModelUsageLedger.forPilot(options);
	const { modelIdentity } = reopened.inspect(scopeId).attempts[0];
	assert.deepEqual(modelIdentity, { ...observation, bindingHash: modelIdentity.bindingHash });
	assert.throws(() => ledger.settleQuiescent(scopeId, first, intent, hash('d'), charge, {
		...observation, model: 'replacement',
	}), { code: 'ERR_USAGE_RECONCILIATION_FAILED' });

	const next = ledger.reserve(scopeId, input(implementation, { operationId: 'next-operation' }));
	const nextIntent = ledger.beginLaunch(scopeId, next, { ...cgroup, inode: '9124' });
	ledger.recordProcess(scopeId, next, { pid: 1235, startTicks: '98311' });
	ledger.settleQuiescent(scopeId, next, nextIntent, hash('e'), charge);
	assert.throws(() => ledger.settleQuiescent(scopeId, next, nextIntent, hash('e'), charge, observation), {
		code: 'ERR_USAGE_RECONCILIATION_FAILED',
	});
	assert.equal(reopened.inspect(scopeId).accounting.heldMicrousd, 0n);
	const file = path.join(root, 'pilot-scopes', `${scopeId}.json`);
	const serialized = JSON.parse(fs.readFileSync(file, 'utf8'));
	serialized.attempts[1].modelIdentity = modelIdentity;
	fs.writeFileSync(file, JSON.stringify(serialized));
	assert.throws(() => reopened.inspect(scopeId), { name: 'TypeError', message: 'Invalid pilot model identity binding' });
});

test('records observed overruns in full and latches admission closed even after process exit', (t) => {
	const { ledger, input } = fixture(t);
	const lease = ledger.reserve(scopeId, input());
	const intent = ledger.beginLaunch(scopeId, lease, cgroup);
	ledger.recordUsage(scopeId, lease, { kind: 'partial', estimatedMicrousd: 72 });
	assert.equal(ledger.inspect(scopeId).accounting.heldMicrousd, 72n);
	ledger.recordQuiescence(scopeId, lease.attemptId, intent, hash('d'));
	ledger.recordUsage(scopeId, lease, { kind: 'complete', estimatedMicrousd: 74 });
	assert.equal(ledger.inspect(scopeId).accounting.estimatedMicrousd, 74n);
	assert.throws(() => ledger.reserve(scopeId, input(review, { estimatedMicrousd: 1 })), {
		code: 'ERR_BUDGET_RESERVATION_DENIED',
	});
});

test('releasing an unlaunched reservation fences its old owner and permits a different run', (t) => {
	const { ledger, input } = fixture(t);
	const lease = ledger.reserve(scopeId, input());
	ledger.abandonUnlaunched(scopeId, lease.attemptId, hash('d'));
	ledger.abandonUnlaunched(scopeId, lease.attemptId, hash('d'));
	assert.equal(ledger.inspect(scopeId).accounting.committedMicrousd, 0n);
	assert.throws(() => ledger.beginLaunch(scopeId, lease, cgroup), { code: 'ERR_OPERATION_IN_PROGRESS' });
	const apiLease = ledger.reserve(scopeId, input(review));
	assert.throws(() => ledger.beginLaunch(scopeId, apiLease, cgroup), TypeError);
	const apiIntent = ledger.beginLaunch(scopeId, apiLease, { kind: 'api-call' });
	ledger.recordQuiescence(scopeId, apiLease.attemptId, apiIntent, hash('d'));
	ledger.recordUsage(scopeId, apiLease, { kind: 'complete', estimatedMicrousd: 50 });
	assert.equal(ledger.inspect(scopeId).accounting.committedMicrousd, 50n);
});

test('two processes cannot reserve the pilot slot simultaneously for distinct runs', async (t) => {
	const { ledger, root, input } = fixture(t);
	const script = `
		import { ModelUsageLedger } from ${JSON.stringify(new URL('./ledger.ts', import.meta.url).href)};
		const ledger = ModelUsageLedger.forPilot({ stateRoot: process.argv[1], now: () => new Date(0) });
		try {
			ledger.reserve(process.argv[2], JSON.parse(process.argv[3]));
			console.log('reserved');
		} catch (error) {
			console.log(error.code);
		}
	`;
	const run = promisify(execFile);
	const reports = await Promise.all([input(), input(review)].map((request) =>
		run(process.execPath, ['--input-type=module', '--eval', script, root, scopeId, JSON.stringify(request)])));
	assert.deepEqual(reports.map(({ stdout }) => stdout.trim()).sort(), ['ERR_CONCURRENCY_LIMIT', 'reserved']);
	assert.equal(ledger.inspect(scopeId).attempts.length, 1);
});
