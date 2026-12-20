import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { inspectPilotSmokeParity } from './pilot-smoke-parity.ts';
import { inspectPilotImplementationParity } from './pilot-implementation-parity.ts';

const hash = (symbol) => symbol.repeat(64);
const scopeId = 'offline-smoke-pair';
const api = { runId: 'offline-smoke-api', phase: 'smoke', profile: 'fixture', routeId: 'api', mode: 'api-call' };
const codex = { ...api, runId: 'offline-smoke-codex', routeId: 'codex', mode: 'cli-segment' };
const cgroup = {
	kind: 'cli-segment', bootId: '3ea23ed2-874b-4157-a8c0-90906ba4453d',
	cgroupPath: 'smoke/attempt', inode: '9123', device: '42',
};
const version = 'gpt-fixture-2026-12-19';

function fixture(t, { members = [api, codex] } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-smoke-pair-'));
	t.after(() => fs.rmSync(root, { force: true, recursive: true }));
	const options = { stateRoot: root, now: () => new Date(0) };
	const ledger = ModelUsageLedger.forPilot(options);
	const registrationHash = ledger.register({ scopeId, members, ceilingMicrousd: 100, policyHash: hash('a') });
	return {
		reopen: () => ModelUsageLedger.forPilot(options), registrationHash,
		settle(member, model, { operationId = member.routeId, estimatedMicrousd = 10, extra = 0, exchangeCount = 1 } = {}) {
			const inputHash = hash('b');
			const { runId } = member;
			const lease = ledger.reserve(scopeId, {
				...member, registrationHash, operationId, inputHash, estimatedMicrousd, deadlineAtMs: 1000,
			});
			const launch = member.mode === 'cli-segment' ? cgroup : { kind: 'api-call' };
			const intent = ledger.beginLaunch(scopeId, lease, launch);
			if (member.mode === 'cli-segment') ledger.recordProcess(scopeId, lease, { pid: 1234, startTicks: '42' });
			ledger.settleQuiescent(scopeId, lease, intent, hash('c'), { kind: 'complete', estimatedMicrousd: estimatedMicrousd + extra },
				model ? { model, exchangeCount, transcriptHash: hash('d') } : undefined);
			return { runId, operationId, inputHash, attemptId: lease.attemptId };
		},
	};
}

test('compares the two durable provider IDs, including matching dated revisions', (t) => {
	const f = fixture(t);
	const first = f.settle(api, version);
	const second = f.settle(codex, version);
	const result = inspectPilotSmokeParity({
		ledger: f.reopen(), scopeId, registrationHash: f.registrationHash, api: first, codex: second,
	});

	test('does not confirm a smoke pair when Codex made more than one observed exchange', (t) => {
		const f = fixture(t);
		const first = f.settle(api, version);
		const second = f.settle(codex, version, { exchangeCount: 2 });
		assert.deepEqual(inspectPilotSmokeParity({
			ledger: f.reopen(), scopeId, registrationHash: f.registrationHash, api: first, codex: second,
		}), { status: 'incomplete', reason: 'smoke-exchanges' });
	});
	assert.equal(result.status, 'match');
	assert.equal(result.api.model, version);
	assert.equal(result.codex.model, version);
	assert.notEqual(result.api.bindingHash, result.codex.bindingHash);
});

test('distinguishes divergent models from missing observations, accounting failure, and replayed references', (t) => {
	const f = fixture(t);
	const first = f.settle(api, version);
	const second = f.settle(codex, 'gpt-other');
	const approval = { ledger: f.reopen(), scopeId, registrationHash: f.registrationHash, api: first, codex: second };
	assert.equal(inspectPilotSmokeParity(approval).status, 'mismatch');
	for (const reference of [{ ...second, inputHash: hash('e') }, { ...second, attemptId: first.attemptId }, first]) {
		const result = inspectPilotSmokeParity({ ...approval, codex: reference });
		assert.equal(result.status, 'incomplete');
	}
	f.settle(api, version, { operationId: 'extra' });
	assert.deepEqual(inspectPilotSmokeParity(approval), { status: 'incomplete', reason: 'smoke-attempts' });
});

test('does not pass with missing identity, overrun, or a non-smoke scope', (t) => {
	for (const [members, codexVersion, extra, reason] of [
		[[api, codex], undefined, 0, 'smoke-identity'],
		[[api, codex], undefined, 1, 'smoke-accounting'],
		[[{ ...api, phase: 'implementation' }, codex], version, 0, 'smoke-scope'],
	]) {
		const f = fixture(t, { members });
		const first = f.settle(members[0], version);
		const second = f.settle(members[1], codexVersion, { extra });
		assert.deepEqual(inspectPilotSmokeParity({
			ledger: f.reopen(), scopeId, registrationHash: f.registrationHash, api: first, codex: second,
		}), { status: 'incomplete', reason });
	}
});

for (const [secondApiModel, expected] of [[version, 'match'], ['gpt-other', 'mismatch'], [undefined, 'incomplete']]) {
	test(`implementation parity is ${expected} when a second API operation reports ${secondApiModel ?? 'no model'}`, t => {
		const armApi = { ...api, phase: 'implementation' };
		const armCodex = { ...codex, phase: 'implementation' };
		const qa = { ...api, phase: 'qa', routeId: 'independent-qa' };
		const f = fixture(t, { members: [armApi, armCodex, qa] });
		const input = { ledger: f.reopen(), scopeId, registrationHash: f.registrationHash,
			apiRunId: api.runId, codexRunId: codex.runId };
		assert.equal(inspectPilotImplementationParity(input).reason, 'implementation-attempts');
		const first = f.settle(armApi, version);
		const extra = f.settle(armApi, secondApiModel, { operationId: 'next' });
		const second = f.settle(armCodex, version, { exchangeCount: 8 });
		f.settle(qa, 'qa-model-must-not-count');
		const result = inspectPilotImplementationParity(input);
		assert.equal(result.status, expected);
		assert.equal(inspectPilotImplementationParity({ ...input, apiRunId: codex.runId }).reason, 'implementation-scope');
		if (expected === 'incomplete') {
			assert.equal(result.reason, 'implementation-identity');
		} else {
			assert.deepEqual(result.api.map(row => row.attemptId), [first.attemptId, extra.attemptId]);
			assert.equal(result.codex[0].inputHash, second.inputHash);
			assert.equal(result.codex[0].exchangeCount, 8);
			assert.match(result.codex[0].receiptHash, /^[a-f0-9]{64}$/u);
		}
	});
}
