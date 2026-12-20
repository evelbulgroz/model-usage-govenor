import fs from 'node:fs';
import path from 'node:path';
import type { PilotSandboxCommand } from '../governor/pilot-process-gate.ts';
import { digest } from '../ledger/ledger-pilot-records.ts';

const settings = [
	'features.api_key_model_discovery=false', 'features.apps=false', 'features.plugins=false',
	'features.remote_plugin=false', 'features.multi_agent_v2=false', 'agents.enabled=false',
	'features.code_mode=false', 'features.shell_tool=false', 'features.unified_exec=false',
	'web_search="disabled"',
] as const;

const wrapper = `
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const { createServer, createConnection } = require('node:net');
const [hostNet, version, ...args] = process.argv.slice(1);
assert.deepEqual(Object.keys(process.env).sort(), ['CODEX_API_KEY', 'CODEX_HOME', 'HOME', 'PATH', 'PWD']);
assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), hostNet);
const env = { HOME: '/home/smoke', PATH: '/usr/bin' };
const check = (command, args) => execFileSync(command, args, { env, encoding: 'utf8', timeout: 3000 });
assert.deepEqual(JSON.parse(check('/usr/sbin/ip', ['-j', 'link'])).map(x => x.ifname), ['lo']);
assert.equal(check('/codex', ['--version']).trim(), 'codex-cli ' + version);
assert.deepEqual(fs.readdirSync('/relay'), ['proxy.sock']);
assert.deepEqual(fs.readdirSync('/work'), []);
assert.equal(fs.statSync('/work').mode & 0o777, 0o555);
const server = createServer(client => {
	const peer = createConnection('/relay/proxy.sock');
	for (const [a, b] of [[client, peer], [peer, client]]) {
		a.on('error', () => b.destroy());
		a.on('close', () => b.destroy());
		a.pipe(b);
	}
});
server.listen(0, '127.0.0.1', () => {
	const child = spawn('/codex', args, { stdio: 'inherit', env: {
		...env, CODEX_HOME: '/home/smoke', CODEX_API_KEY: process.env.CODEX_API_KEY,
		HTTPS_PROXY: 'http://127.0.0.1:' + server.address().port,
		SSL_CERT_FILE: '/pilot-ca.crt', CODEX_PILOT_MODEL_OBSERVATIONS: '/observation.jsonl',
	} });
	child.once('error', () => process.exit(1));
	child.once('close', code => process.exit(code ?? 1));
});
`;

interface SmokeFiles {
	binary: string;
	companion: string;
	ca: string;
	relayDir: string;
	node: string;
	scratch: string;
	observation: string;
	hostNet: string;
}

function command(files: SmokeFiles, version: string, args: readonly string[]): PilotSandboxCommand {
	const schema = path.join(files.scratch, 'schema.json');
	return {
		executable: '/usr/bin/bwrap',
		env: {},
		args: [
			'--unshare-all', '--die-with-parent', '--new-session',
			'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
			'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', '/home/smoke',
			'--ro-bind', files.node, '/node', '--ro-bind', files.binary, '/codex',
			'--ro-bind', files.companion, '/codex-code-mode-host', '--ro-bind', files.ca, '/pilot-ca.crt',
			'--ro-bind', files.relayDir, '/relay', '--bind', files.scratch, '/artifacts',
			'--ro-bind', schema, '/schema.json', '--ro-bind', schema, '/artifacts/schema.json',
			'--bind', files.observation, '/observation.jsonl',
			'--ro-bind', schema, '/artifacts/model-observation.jsonl',
			'--perms', '0555', '--dir', '/work', '--chdir', '/work',
			'--setenv', 'HOME', '/home/smoke', '--setenv', 'CODEX_HOME', '/home/smoke', '--setenv', 'PATH', '/usr/bin',
			'--', '/node', '-e', wrapper, '--', files.hostNet, version,
			...settings.flatMap(value => ['-c', value]), ...args,
		],
	};
}

export interface SmokeSandboxPins {
	readonly version: string;
	readonly binaryHash: string;
	readonly companionHash: string;
	readonly caHash: string;
}

export function smokeSandboxConfigHash(pins: SmokeSandboxPins): string {
	return digest({
		kind: 'no-bridge-codex-smoke-v1', pins, nodeVersion: process.version,
		command: command({
			binary: '<binary>', companion: '<companion>', ca: '<ca>', relayDir: '<relay>',
			scratch: '<scratch>', observation: '<observation>', hostNet: '<host-net>', node: '<node>',
		}, pins.version, ['<governed-codex-argv>']),
	});
}

export function buildSmokeSandbox({
	binary, companion, ca, socketPath, version,
}: Pick<SmokeFiles, 'binary' | 'companion' | 'ca'> & { socketPath: string; version: string }) {
	if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version) || path.basename(socketPath) !== 'proxy.sock' ||
		![binary, companion, ca, socketPath].every(file => path.isAbsolute(file))) throw new TypeError('Invalid smoke sandbox paths');
	const hostNet = fs.readlinkSync('/proc/self/ns/net');
	const node = fs.realpathSync(process.execPath);
	return (argv: readonly string[], scratch: string, observation?: string): PilotSandboxCommand => {
		const args = [...argv];
		const schema = args.indexOf('--output-schema') + 1;
		const output = args.indexOf('--output-last-message') + 1;
		if (args[0] !== 'exec' || !schema || !output || observation !== path.join(scratch, 'model-observation.jsonl') ||
			args[schema] !== path.join(scratch, 'schema.json') || args[output] !== path.join(scratch, 'final.json')) {
			throw new TypeError('Invalid governed smoke invocation');
		}
		args[schema] = '/schema.json';
		args[output] = '/artifacts/final.json';
		return command({ binary, companion, ca, relayDir: path.dirname(socketPath), scratch, observation, hostNet, node }, version, args);
	};
}
