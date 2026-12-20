import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { digest } from '../ledger/ledger-pilot-records.ts';
import { cleanupTestRoot } from '../testing/test-support.mjs';
import { createPilotCgroup, recoverPilotCgroup } from './pilot-cgroup.ts';
import { recoverPilotLaunch } from './pilot-launch-supervisor.ts';
import { launchGatedPilotProcess } from './pilot-process-gate.ts';

const fenceHash = 'a'.repeat(64);
const identity = {
	kind: 'cli-segment', cgroupPath: 'governor-codex-00000000-0000-0000-0000-000000000001',
	bootId: '00000000-0000-0000-0000-000000000002', inode: '7', device: '42',
};

function tempRoot(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-launch-'));
	t.after(() => cleanupTestRoot(root));
	return root;
}

for (const mode of ['acknowledged', 'rejected', 'aborted', 'join-failed']) {
	test(`gates a fixture executable when the launch is ${mode}`, { timeout: 5000 }, async (t) => {
		const root = tempRoot(t);
		const marker = path.join(root, 'journal');
		const join = path.join(root, 'join');
		fs.writeFileSync(join, '');
		const fd = fs.openSync(join, mode === 'join-failed' ? 'r' : 'w');
		const controller = new AbortController();
		if (mode === 'aborted') controller.abort();
		const command = {
			executable: process.execPath,
			args: ['-e', `const fs = require('node:fs');
				process.stdout.write(fs.readFileSync(process.argv[1], 'utf8') + ':' +
					process.env.FIXTURE_SECRET + ':' + fs.readFileSync(0, 'utf8'));`, marker],
			env: { FIXTURE_SECRET: 'synthetic' },
		};
		let running;
		try {
			running = launchGatedPilotProcess({
				command, cwd: root, stdin: 'synthetic prompt', joinFd: fd, signal: controller.signal,
				recordJoinedProcess: (pid) => {
					assert.ok(pid > 0);
					assert.equal(fs.readFileSync(join, 'utf8'), '0');
					if (mode !== 'acknowledged') throw new Error('Ledger refused launch');
					fs.writeFileSync(marker, 'journaled');
				},
			});
		} finally {
			fs.closeSync(fd);
		}
		t.after(running.cancelGate);
		const [code, stdout] = await Promise.all([running.exit, buffer(running.stdout)]);
		if (mode === 'acknowledged') {
			assert.equal(code, 0);
			assert.equal(stdout.toString(), 'journaled:synthetic:synthetic prompt');
		} else {
			assert.notEqual(code, 0);
			assert.equal(stdout.length, 0);
			assert.equal(fs.existsSync(marker), false);
		}
	});
}

test('requires a cgroup v2 filesystem and never creates a leaf in a regular directory', (t) => {
	const root = tempRoot(t);
	assert.throws(() => createPilotCgroup(root), /delegated cgroup v2 root/);
	assert.deepEqual(fs.readdirSync(root), []);
});

for (const mode of ['verified', 'missing-fence', 'empty-fence', 'fence-timeout', 'helper-timeout', 'wrong-identity', 'populated']) {
	test(`returns cgroup closure evidence only with both proofs: ${mode}`, async () => {
		const steps = [];
		let killed = false;
		const cgroup = {
			identity,
			isEmpty() {
				if (mode === 'wrong-identity') throw new Error('Cgroup identity changed');
				return killed && mode !== 'populated';
			},
			terminate() {
				steps.push('terminate');
				killed = true;
			},
		};
		const proof = await recoverPilotCgroup({
			cgroup, timeoutMs: 20,
			helperExited: mode === 'helper-timeout' ? new Promise(() => {}) : undefined,
			async fenceBridge() {
				steps.push('fence');
				if (mode === 'fence-timeout') return new Promise(() => {});
				if (mode === 'empty-fence') return '';
				return mode === 'missing-fence' ? undefined : fenceHash;
			},
		});
		assert.deepEqual(steps, mode === 'wrong-identity' ? ['fence'] : ['fence', 'terminate']);
		assert.equal(proof, mode === 'verified' ? digest({ identity, fenceHash, empty: true }) : undefined);
	});
}

test('rejects unauthorized recovery and revokes the launch gate before fencing even with unknown cgroup identity', async (t) => {
	const root = tempRoot(t);
	const ledger = ModelUsageLedger.forPilot({ stateRoot: root, now: () => new Date(0) });
	const scopeId = 'pilot-recovery';
	const member = { runId: 'pilot', phase: 'implementation', profile: 'pilot', routeId: 'codex', mode: 'cli-segment' };
	const registrationHash = ledger.register({ scopeId, policyHash: fenceHash, ceilingMicrousd: 100, members: [member] });
	const lease = ledger.reserve(scopeId, {
		...member, registrationHash, operationId: 'task', inputHash: fenceHash, estimatedMicrousd: 50, deadlineAtMs: 1000,
	});
	ledger.beginLaunch(scopeId, lease, identity);
	const options = {
		ledger, scopeId, attemptId: lease.attemptId, delegatedRoot: root, artifactRoot: root, cleanupTimeoutMs: 50,
		async fenceBridge(scope, attempt) {
			assert.equal(scope, scopeId);
			assert.equal(attempt, lease.attemptId);
			assert.throws(() => ledger.recordProcess(scopeId, lease, { pid: 1000, startTicks: '42' }), {
				code: 'ERR_OPERATION_IN_PROGRESS',
			});
			return fenceHash;
		},
	};
	await assert.rejects(recoverPilotLaunch({ ...options, authorize: async () => false }), /not authorized/);
	assert.equal(ledger.inspect(scopeId).attempts[0].recoveryStarted, undefined);
	assert.equal(await recoverPilotLaunch({ ...options, authorize: async () => true }), 'held');
	assert.equal(ledger.inspect(scopeId).attempts[0].quiescenceHash, undefined);
	assert.equal(ledger.inspect(scopeId).accounting.heldMicrousd, 50n);
});
