import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { cleanupTestRoot } from '../testing/test-support.mjs';
import { codexPilotInputHash, executePilotCodex } from './pilot-codex.ts';

const hash = (symbol) => symbol.repeat(64);
const scopeId = 'governed-pilot';
const member = { runId: 'pilot-codex', phase: 'implementation', profile: 'codex-pilot', routeId: 'codex', mode: 'cli-segment' };
const segment = {
	prompt: 'Synthetic task',
	signal: new AbortController().signal,
	structuredOutputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
};
const model = 'test-model';
const candidateBindingHash = hash('b');
const launchConfigHash = hash('c');

async function* bytes(text) {
	yield Buffer.from(text);
}

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-composition-'));
	t.after(() => cleanupTestRoot(root));
	const ledger = ModelUsageLedger.forPilot({ stateRoot: root, now: () => new Date(0) });
	const registrationHash = ledger.register({ scopeId, policyHash: hash('a'), ceilingMicrousd: 100, members: [member] });
	const admission = {
		...member, registrationHash, operationId: 'implementation',
		inputHash: codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash),
		estimatedMicrousd: 50, deadlineAtMs: 1000,
	};
	let launches = 0;
	const prepared = {
		identity: {
			kind: 'cli-segment', bootId: '3ea23ed2-874b-4157-a8c0-90906ba4453d',
			cgroupPath: 'pilot/attempt-1', inode: '9123', device: '42',
		},
		launch(_invocation, _signal, recordProcess) {
			assert.deepEqual(ledger.inspect(scopeId).attempts[0].launch, prepared.identity);
			launches++;
			recordProcess({ pid: 1234, startTicks: '42' });
			return {
				stdout: bytes('{"type":"turn.started"}\n{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}\n'),
				exit: Promise.resolve({ outcome: 'clean', quiescent: true }),
				readFinalOutput: () => bytes('{}'),
			};
		},
		stop: async () => 'quiescent',
		quiescenceEvidence: async () => hash('d'),
	};
	const options = {
		ledger, scopeId, admission, segment, model, candidateBindingHash, launchConfigHash,
		prepare: async (binding) => {
			const [attempt] = ledger.inspect(scopeId).attempts;
			assert.deepEqual(binding, { scopeId, attemptId: attempt.attemptId });
			assert.equal(attempt.launch, undefined);
			return prepared;
		}, estimate: () => 25, now: () => 0,
	};
	return { ledger, prepared, options, launches: () => launches };
}

test('persists launch intent before invoking the transport and admits a duplicate only as replay', async (t) => {
	const f = fixture(t);
	const result = await executePilotCodex(f.options);
	assert.equal(result.status, 'finished');
	assert.equal(result.result.status, 'succeeded');
	assert.deepEqual(result.author, {
		canonicalVendor: 'openai', scopeId, attemptId: result.attemptId, operationId: f.options.admission.operationId,
		inputHash: f.options.admission.inputHash, evidenceHash: result.author.evidenceHash,
	});
	assert.match(result.author.evidenceHash, /^[a-f0-9]{64}$/);
	assert.equal(f.ledger.inspect(scopeId).accounting.estimatedMicrousd, 25n);
	assert.deepEqual(await executePilotCodex(f.options), {
		status: 'existing', active: false, attemptId: result.attemptId,
	});
	assert.equal(f.launches(), 1);
});

test('blocks a changed candidate or unaffordable operation without preparing or launching', async (t) => {
	const f = fixture(t);
	const prepare = () => assert.fail('denied operation reached preparation');
	await assert.rejects(executePilotCodex({ ...f.options, candidateBindingHash: hash('e'), prepare }), {
		code: 'ERR_OPERATION_ID_REUSED',
	});
	await assert.rejects(executePilotCodex({
		...f.options, admission: { ...f.options.admission, estimatedMicrousd: 101 }, prepare,
	}), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.equal(f.ledger.inspect(scopeId).attempts.length, 0);
});

test('binds reasoning effort before preparing and passes the approved effort to Codex', async (t) => {
	const f = fixture(t);
	const low = { ...segment, reasoningEffort: 'low' };
	const inputHash = codexPilotInputHash(low, model, candidateBindingHash, launchConfigHash);
	assert.notEqual(inputHash, f.options.admission.inputHash);
	const admission = { ...f.options.admission, inputHash };
	await assert.rejects(executePilotCodex({
		...f.options, admission, segment: { ...low, reasoningEffort: 'high' },
	}), { code: 'ERR_OPERATION_ID_REUSED' });
	assert.throws(() => codexPilotInputHash({ ...low, reasoningEffort: 'low", injected=true' }, model,
		candidateBindingHash, launchConfigHash), /reasoning effort/u);
	assert.equal(f.ledger.inspect(scopeId).attempts.length, 0);
	const launch = f.prepared.launch;
	f.prepared.launch = (invocation, signal, recordProcess) => {
		const argv = invocation.argv({ schemaPath: '/private/schema', finalOutputPath: '/private/result' });
		const index = argv.indexOf('model_reasoning_effort="low"');
		assert.ok(index > 0);
		assert.equal(argv[index - 1], '--config');
		return launch(invocation, signal, recordProcess);
	};
	assert.equal((await executePilotCodex({ ...f.options, admission, segment: low })).result.status, 'succeeded');
});

test('a complete response without durable quiescence retains capacity and does not return output', async (t) => {
	const f = fixture(t);
	f.prepared.quiescenceEvidence = async () => undefined;
	const result = await executePilotCodex(f.options);
	assert.equal(result.reason, 'quiescence');
	assert.equal('result' in result, false);
	assert.equal('author' in result, false);
	assert.equal(f.ledger.inspect(scopeId).accounting.heldMicrousd, 50n);
	assert.equal((await executePilotCodex(f.options)).active, true);
	assert.equal(f.launches(), 1);
});

test('an overrun is recorded and suppresses otherwise successful output', async (t) => {
	const f = fixture(t);
	const result = await executePilotCodex({ ...f.options, estimate: () => 60 });
	assert.equal(result.reason, 'overrun');
	assert.equal('result' in result, false);
	assert.equal(f.ledger.inspect(scopeId).accounting.committedMicrousd, 60n);
	await assert.rejects(executePilotCodex({
		...f.options, admission: { ...f.options.admission, operationId: 'repair' },
	}), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
});
