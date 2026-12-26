import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildTaskSandbox, taskSandboxConfigHash } from './pilot-task-sandbox.ts';

async function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-task-sandbox-'));
	const servers = [];
	t.after(() => {
		for (const server of servers) server.close();
		fs.rmSync(root, { recursive: true, force: true });
	});
	const file = (name, bytes = '', mode = 0o600) => {
		const result = path.join(root, name);
		fs.writeFileSync(result, bytes, { mode });
		return result;
	};
	const scratch = path.join(root, 'artifacts');
	fs.mkdirSync(scratch);
	const socket = async name => {
		const target = path.join(root, name);
		const server = createServer(client => client.end());
		servers.push(server.listen(target));
		await once(server, 'listening');
		return target;
	};
	const [proxySocket, bridgeSocket] = await Promise.all(['proxy.sock', 'mcp.sock'].map(socket));
	const binary = file('codex', `
#!/usr/bin/sh
if [ "$1" = "--version" ]; then /usr/bin/touch "$CODEX_HOME/fixture-state" && echo "codex-cli 0.178.0"; exit $?; fi
test ! -e /relay/oracle && test ! -e /work/.git && test -f "$CODEX_HOME/fixture-state" || exit 1
echo "fixture saw only approved mounts"
`.trimStart(), 0o700);
	const files = {
		binary, companion: file('companion'), ca: file('ca.pem'), version: '0.178.0',
		proxySocket, bridgeSocket, bridgeUrl: 'http://127.0.0.1:30882/mcp',
	};
	const schema = file('artifacts/schema.json', '{}');
	const observation = file('artifacts/model-observation.jsonl');
	const argv = ['exec', '--config', 'approval_policy="never"', '--sandbox', 'read-only',
		'--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '--json', '--model', 'gpt-fixture',
		'--output-schema', schema, '--output-last-message', path.join(scratch, 'final.json'), '-'];
	const oracle = file('oracle', 'hidden fixture bytes');
	return { files, scratch, observation, argv, oracle };
}

test('builds a fixed four-tool task sandbox with no candidate or enclosing relay directory mount', async t => {
	const { files, scratch, observation, argv, oracle } = await fixture(t);
	const command = buildTaskSandbox(files)(argv, scratch, observation);
	assert.deepEqual(command.env, {});
	assert.ok(!command.args.includes(oracle));
	assert.ok(!command.args.includes(path.dirname(files.proxySocket)));
	assert.ok(command.args.includes('mcp_servers.fixture.enabled_tools=["list_paths","read_file","propose_edit","run_check"]'));
	assert.deepEqual(command.args.slice(-5), ['--output-schema', '/schema.json', '--output-last-message', '/artifacts/final.json', '-']);
	assert.ok(command.args.includes('--remount-ro') && command.args.includes('--unshare-all'));
	assert.ok(command.args.includes('/web-pki.crt'));
	assert.ok(command.args.some(arg => arg.includes("SSL_CERT_FILE: '/tmp/trust.pem'") && arg.includes('/web-pki.crt')));
	const pins = { version: files.version, binaryHash: 'a'.repeat(64), companionHash: 'b'.repeat(64), caHash: 'c'.repeat(64) };
	assert.notEqual(taskSandboxConfigHash(pins), taskSandboxConfigHash({ ...pins, caHash: 'd'.repeat(64) }));
});

test('denies missing observation, unknown MCP destination, non-socket relay and extra CLI flags before launch', async t => {
	const { files, scratch, argv, oracle, observation } = await fixture(t);
	assert.throws(() => buildTaskSandbox({ ...files, bridgeSocket: oracle }), /Invalid task sandbox inputs/);
	for (const bridgeUrl of ['', 'http://localhost:30882/mcp', 'http://127.0.0.1:70000/mcp', 'http://127.0.0.1:30882/else']) {
		assert.throws(() => buildTaskSandbox({ ...files, bridgeUrl }), /Invalid task sandbox inputs/);
	}
	assert.throws(() => buildTaskSandbox(files)(argv, scratch), /Invalid governed task invocation/);
	assert.throws(() => buildTaskSandbox(files)([...argv, '--config', 'features.shell_tool=true'], scratch, observation),
		/Invalid governed task invocation/);
});

test('the offline kernel probe starts the fixed task sandbox without seeing candidate or oracle artifacts', {
	skip: process.env.AGENT_SDLC_FIXTURE_TASK_SANDBOX !== '1',
}, async t => {
	const { files, scratch, observation, argv } = await fixture(t);
	const command = buildTaskSandbox(files)(argv, scratch, observation);
	const output = execFileSync(command.executable, command.args, {
		encoding: 'utf8', env: { CODEX_API_KEY: 'synthetic-only', AGENT_SDLC_BRIDGE_TOKEN: 'synthetic-bridge' }, timeout: 5000,
	});
	assert.equal(output.trim(), 'fixture saw only approved mounts');
});
