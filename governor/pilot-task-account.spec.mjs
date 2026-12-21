import assert from 'node:assert/strict';
import test from 'node:test';
import { trackPilotTaskAccounts } from './pilot-task-account.ts';

const operation = { runId: 'approved-implementer', operationId: 'stage:one' };
const api = 'api-authorization-header';
const codex = 'codex-isolated-process-key';
const row = (mode = 'api-call') => ({
	attemptId: 'qualified-attempt',
	request: { ...operation, phase: 'implementation', mode, estimatedMicrousd: 50 },
	launch: { kind: mode }, ...(mode === 'cli-segment' ? { process: { pid: 12, startTicks: '20' } } : {}),
	quiescenceHash: 'a'.repeat(64), usage: { kind: 'complete', estimatedMicrousd: 25 },
	modelIdentity: { model: 'observed-model', bindingHash: 'b'.repeat(64) },
});

test('requires a credential-path observation and a still-matching settled implementation', () => {
	for (const [mode, source] of [['api-call', api], ['cli-segment', codex]]) {
		const attempt = row(mode);
		const accounts = trackPilotTaskAccounts(() => [attempt]);
		assert.equal(accounts.read(operation), undefined);
		accounts.record(operation, source, attempt.attemptId);
		assert.deepEqual(accounts.read(operation), {
			modelId: 'observed-model', observationBindingHash: 'b'.repeat(64),
			accountMode: 'process-api-key', credentialSource: source, revision: null,
		});
		assert.equal(accounts.read({ ...operation, runId: 'other-arm' }), undefined);
		attempt.modelIdentity.bindingHash = 'c'.repeat(64);
		assert.equal(accounts.read(operation), undefined);
	}
});

test('cannot attest duplicate, held, QA, unlaunched, wrong-attempt or overrun operations', () => {
	for (const attempts of [[], [row(), row()], [{ ...row(), launch: undefined }],
		[{ ...row(), usage: { kind: 'complete', estimatedMicrousd: 51 } }],
		[{ ...row(), request: { ...row().request, phase: 'qa' } }],
		[{ ...row(), modelIdentity: undefined }], [{ ...row(), quiescenceHash: undefined }],
		[{ ...row(), usage: { kind: 'missing' } }], [{ ...row('cli-segment'), process: undefined }]]) {
		const accounts = trackPilotTaskAccounts(() => attempts);
		accounts.record(operation, api, row().attemptId);
		accounts.record(operation, codex, row().attemptId);
		assert.equal(accounts.read(operation), undefined);
	}
	const accounts = trackPilotTaskAccounts(() => [row()]);
	accounts.record(operation, api, 'different-attempt');
	assert.equal(accounts.read(operation), undefined);
	const unavailable = trackPilotTaskAccounts(() => { throw new Error('test ledger fault'); });
	unavailable.record(operation, api);
	assert.equal(unavailable.read(operation), undefined);
});
