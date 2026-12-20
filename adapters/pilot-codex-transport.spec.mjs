import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexPilotInputHash, executePilotCodex } from '../governor/pilot-codex.ts';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { cleanupTestRoot } from '../testing/test-support.mjs';
import { prepareAdmittedCodexTransport, prepareLiveTaskCodexTransport } from './pilot-codex-transport.ts';

const hash = ch => ch.repeat(64);
const scopeId = 'codex-transport-fixture';
const model = 'fixture-model';
const member = { runId: 'codex-transport-run', phase: 'implementation', profile: 'fixture', routeId: 'codex', mode: 'cli-segment' };
const identity = {
	kind: 'cli-segment', bootId: '3ea23ed2-874b-4157-a8c0-90906ba4453d',
	cgroupPath: 'pilot/attempt-1', inode: '9123', device: '42',
};

function fixture(t, phase = 'implementation') {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-transport-'));
	const ledger = ModelUsageLedger.forPilot({ stateRoot: root });
	const controller = new AbortController();
	const deadlineAtMs = Date.now() + 10_000;
	const scopedMember = { ...member, phase };
	const registrationHash = ledger.register({ scopeId, policyHash: hash('a'), ceilingMicrousd: 100, deadlineAtMs, members: [scopedMember] });
	const segment = {
		prompt: 'Synthetic probe', signal: controller.signal,
		structuredOutputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
	};
	const candidateBindingHash = hash('b');
	const launchConfigHash = hash('c');
	const admission = {
		...scopedMember, registrationHash, operationId: 'probe', estimatedMicrousd: 50, deadlineAtMs,
		inputHash: codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash),
	};
	const transportOptions = {
		ledger, scopeId, signal: controller.signal, maxTunnels: 5, idleTimeoutMs: 2000, stateDir: root,
		env: { CODEX_API_KEY: 'synthetic-only' },
	};
	let transport;
	t.after(async () => {
		await transport?.close();
		controller.abort();
		cleanupTestRoot(root);
	});
	return {
		root, ledger, admission, transportOptions,
		execute: { ledger, scopeId, admission, model, segment, candidateBindingHash, launchConfigHash, estimate: () => 1 },
		async open(overrides) {
			transport = await prepareAdmittedCodexTransport({ ...transportOptions, ...overrides });
			return transport;
		},
	};
}

async function connectStatus(socketPath) {
	const socket = createConnection(socketPath);
	socket.setEncoding('utf8');
	socket.setTimeout(3000, () => socket.destroy(new Error('Fixture CONNECT timed out')));
	try {
		await once(socket, 'connect');
		const result = once(socket, 'data');
		socket.write('CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n');
		return (await result)[0].split(' ')[1];
	} finally {
		socket.destroy();
	}
}

test('missing dedicated key abandons the reservation before opening a listener or journaling a launch', async t => {
	const f = fixture(t);
	const result = await executePilotCodex({
		...f.execute,
		prepare: ({ attemptId }) => f.open({
			attemptId, env: { OPENAI_API_KEY: 'synthetic-parent-only' },
			dialFixture: () => assert.fail('missing key reached the dialer'),
		}),
	});
	assert.equal(result.status, 'blocked');
	assert.equal(result.reason, 'preparation');
	const { attempts: [attempt], accounting } = f.ledger.inspect(scopeId);
	assert.equal(attempt.launch, undefined);
	assert.equal(attempt.usage.kind, 'proven-no-execution');
	assert.equal(accounting.committedMicrousd, 0n);
	assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('connect-')), false);
});

test('tunnels require the exact journaled CLI process and stop being admitted on recovery', async t => {
	const f = fixture(t);
	const upstream = createServer(socket => socket.resume());
	upstream.listen(0, '127.0.0.1');
	await once(upstream, 'listening');
	t.after(() => upstream.close());
	const lease = f.ledger.reserve(scopeId, f.admission);
	let dialed = 0;
	const transport = await f.open({ attemptId: lease.attemptId, dialFixture(host, port) {
		assert.deepEqual([host, port], ['api.openai.com', 443]);
		dialed++;
		return createConnection(upstream.address().port, '127.0.0.1');
	} });
	assert.equal(await connectStatus(transport.socketPath), '502');
	f.ledger.beginLaunch(scopeId, lease, identity);
	assert.equal(await connectStatus(transport.socketPath), '502');
	assert.equal(dialed, 0);
	f.ledger.recordProcess(scopeId, lease, { pid: 1234, startTicks: '42' });
	assert.equal(await connectStatus(transport.socketPath), '200');
	f.ledger.beginCliRecovery(scopeId, lease.attemptId);
	assert.equal(await connectStatus(transport.socketPath), '502');
	assert.equal(dialed, 1);
});

test('unreserved launches and failed cgroup preparation do not leave egress listeners', async t => {
	const f = fixture(t);
	await assert.rejects(f.open({ attemptId: 'unreserved' }), /unlaunched pilot reservation/u);
	const lease = f.ledger.reserve(scopeId, f.admission);
	const transport = await f.open({ attemptId: lease.attemptId, dialFixture: () => assert.fail('isolation failure dialed') });
	await assert.rejects(transport.prepareLaunch({
		delegatedRoot: path.join(f.root, 'missing-cgroup'), artifactRoot: f.root, cleanupTimeoutMs: 1000,
		bridgeToken: 'x'.repeat(43), fenceBridge: async () => hash('d'),
		sandboxCommand: () => assert.fail('unavailable isolation prepared a command'),
	}));
	assert.equal(fs.existsSync(transport.socketPath), false);
	assert.equal(f.ledger.inspect(scopeId).attempts[0].launch, undefined);
});

test('no-bridge launch rejects non-smoke or unbound smoke reservations even with a fixture dialer', async t => {
	for (const phase of ['implementation', 'smoke']) {
		const f = fixture(t, phase);
		const lease = f.ledger.reserve(scopeId, f.admission);
		const transport = await f.open({
			attemptId: lease.attemptId,
			dialFixture: () => assert.fail('denied launch dialed'),
		});
		await assert.rejects(transport.prepareSmokeLaunch({
			delegatedRoot: path.join(f.root, 'missing-cgroup'), artifactRoot: f.root, cleanupTimeoutMs: 1000,
		}, { binary: '/codex', companion: '/companion', ca: '/ca.crt', version: '0.178.0' }), /transport is not available for launch/u);
		assert.equal(fs.existsSync(transport.socketPath), false);
		assert.equal(f.ledger.inspect(scopeId).attempts[0].launch, undefined);
	}
});

test('production task transport exposes only its fixed launcher after a reserved implementation attempt', async t => {
	const f = fixture(t);
	await assert.rejects(prepareLiveTaskCodexTransport({ ...f.transportOptions, attemptId: 'unreserved' }),
		/unlaunched pilot reservation/);
	const lease = f.ledger.reserve(scopeId, f.admission);
	const transport = await prepareLiveTaskCodexTransport({ ...f.transportOptions, attemptId: lease.attemptId });
	try {
		assert.deepEqual(Object.keys(transport).sort(), ['close', 'prepareTaskLaunch']);
		assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('connect-')), true);
	} finally {
		await transport.close();
	}
	assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('connect-')), false);
	f.ledger.beginLaunch(scopeId, lease, identity);
	await assert.rejects(prepareLiveTaskCodexTransport({ ...f.transportOptions, attemptId: lease.attemptId }),
		/unlaunched pilot reservation/);
});

test('production task transport rejects a smoke reservation without opening a relay', async t => {
	const f = fixture(t, 'smoke');
	const lease = f.ledger.reserve(scopeId, f.admission);
	await assert.rejects(prepareLiveTaskCodexTransport({ ...f.transportOptions, attemptId: lease.attemptId }),
		/unlaunched pilot reservation/);
	assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('connect-')), false);
});
