import fs from 'node:fs';
import path from 'node:path';
import type { PilotSandboxCommand } from '../governor/pilot-process-gate.ts';
import { bindingDigest as digest } from '../policy/implementation-contract.ts';

/** Public roots for the transparent CONNECT tunnel. The pilot CA remains trusted for the local test server. */
export const webPkiBundle = '/etc/ssl/certs/ca-certificates.crt';
const tools = ['list_paths', 'read_file', 'propose_edit', 'run_check'];
const settings = [
	'features.api_key_model_discovery=false', 'features.apps=false', 'features.plugins=false',
	'features.remote_plugin=false', 'features.multi_agent_v2=false', 'agents.enabled=false',
	'features.code_mode=false', 'features.shell_tool=false', 'features.unified_exec=false', 'web_search="disabled"',
	'mcp_servers.fixture.bearer_token_env_var="AGENT_SDLC_BRIDGE_TOKEN"', 'mcp_servers.fixture.required=true',
	`mcp_servers.fixture.enabled_tools=${JSON.stringify(tools)}`,
	...tools.map(name => `mcp_servers.fixture.tools.${name}.approval_mode="approve"`),
];

const wrapper = `
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { createServer, createConnection } = require('node:net');
const [hostNet, version, bridgePort, ...args] = process.argv.slice(1);
assert.deepEqual(Object.keys(process.env).sort(),
	['AGENT_SDLC_BRIDGE_TOKEN', 'CODEX_API_KEY', 'CODEX_HOME', 'HOME', 'PATH', 'PWD']);
assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), hostNet);
const env = { HOME: '/home/task', CODEX_HOME: '/home/task', PATH: '/usr/bin' };
const check = (command, args) => execFileSync(command, args, { env, encoding: 'utf8', timeout: 3000 });
assert.deepEqual(JSON.parse(check('/usr/sbin/ip', ['-j', 'link'])).map(x => x.ifname), ['lo']);
assert.deepEqual(fs.readdirSync('/relay').sort(), ['mcp.sock', 'proxy.sock']);
assert.deepEqual(fs.readdirSync('/artifacts').sort(), ['model-observation.jsonl', 'schema.json']);
assert.deepEqual(fs.readdirSync('/work'), []);
assert.deepEqual(fs.readdirSync('/home/task'), []);
assert.throws(() => fs.writeFileSync('/work/.write-probe', ''), { code: 'EROFS' });
assert.equal(check('/codex', ['--version']).trim(), 'codex-cli ' + version);
async function listen(socket, port) {
	const listener = createServer(client => {
		const peer = createConnection(socket);
		for (const [a, b] of [[client, peer], [peer, client]]) {
			a.on('error', () => b.destroy());
			a.on('close', () => b.destroy());
			a.pipe(b);
		}
	});
	listener.listen(port, '127.0.0.1');
	await once(listener, 'listening');
	return listener.address().port;
}
async function main() {
	fs.writeFileSync('/tmp/trust.pem', fs.readFileSync('/pilot-ca.crt', 'utf8') + '\\n' + fs.readFileSync('/web-pki.crt', 'utf8'), { mode: 0o600 });
	await listen('/relay/mcp.sock', Number(bridgePort));
	const port = await listen('/relay/proxy.sock', 0);
	const child = spawn('/codex', args, { stdio: 'inherit', env: {
		...env, CODEX_API_KEY: process.env.CODEX_API_KEY,
		AGENT_SDLC_BRIDGE_TOKEN: process.env.AGENT_SDLC_BRIDGE_TOKEN,
		HTTPS_PROXY: 'http://127.0.0.1:' + port, NO_PROXY: '127.0.0.1',
		SSL_CERT_FILE: '/tmp/trust.pem', CODEX_PILOT_MODEL_OBSERVATIONS: '/observation.jsonl',
	} });
	const [code] = await once(child, 'close');
	process.exit(code ?? 1);
}
main().catch(() => process.exit(1));
`;

interface TaskSandboxFiles {
	binary: string;
	companion: string;
	ca: string;
	proxySocket: string;
	bridgeSocket: string;
	bridgeUrl: string;
	version: string;
}

function command({
	binary, companion, ca, proxySocket, bridgeSocket, bridgeUrl, version, node, scratch, observation, hostNet, bridgePort,
}: TaskSandboxFiles & {
	node: string; scratch: string; observation: string; hostNet: string; bridgePort: string;
}, args: readonly string[]): PilotSandboxCommand {
	const schema = path.join(scratch, 'schema.json');
	return {
		executable: '/usr/bin/bwrap', env: {},
		args: [
			'--unshare-all', '--die-with-parent', '--new-session',
			'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
			'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', '/home/task',
			'--ro-bind', node, '/node', '--ro-bind', binary, '/codex', '--ro-bind', companion, '/codex-code-mode-host',
			'--ro-bind', ca, '/pilot-ca.crt', '--ro-bind', webPkiBundle, '/web-pki.crt',
			'--ro-bind', proxySocket, '/relay/proxy.sock', '--ro-bind', bridgeSocket, '/relay/mcp.sock',
			'--bind', scratch, '/artifacts', '--ro-bind', schema, '/schema.json',
			'--ro-bind', schema, '/artifacts/schema.json', '--bind', observation, '/observation.jsonl',
			'--ro-bind', schema, '/artifacts/model-observation.jsonl',
			'--tmpfs', '/work', '--remount-ro', '/work', '--chdir', '/work',
			'--setenv', 'HOME', '/home/task', '--setenv', 'CODEX_HOME', '/home/task', '--setenv', 'PATH', '/usr/bin',
			'--', '/node', '-e', wrapper, '--', hostNet, version, bridgePort,
			...settings.flatMap(value => ['-c', value]), '-c', `mcp_servers.fixture.url="${bridgeUrl}"`, ...args,
		],
	};
}

export function taskSandboxConfigHash(pins: { version: string; binaryHash: string; companionHash: string; caHash: string }) {
	return digest({ kind: 'bridge-only-codex-task-v1', pins, nodeVersion: process.version, command: command({
		binary: '<binary>', companion: '<companion>', ca: '<ca>', proxySocket: '<proxy-socket>', bridgeSocket: '<mcp-socket>',
		bridgeUrl: '<loopback-mcp-url>', version: pins.version, node: '<node>', scratch: '<scratch>',
		observation: '<observation>', hostNet: '<host-net>', bridgePort: '<bridge-port>',
	}, ['<governed-codex-argv>']) });
}

function taskArgv(argv: readonly string[], scratch: string): string[] {
	const prefix = [
		'exec', '--config', 'approval_policy="never"', '--sandbox', 'read-only',
		'--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '--json', '--model',
	];
	const model = argv[prefix.length];
	const index = prefix.length + 1;
	const effort = argv[index] === '--config' ? argv.slice(index, index + 2) : [];
	const outputFiles = ['--output-schema', path.join(scratch, 'schema.json'), '--output-last-message', path.join(scratch, 'final.json'), '-'];
	const expected = [...prefix, model, ...effort, ...outputFiles];
	if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(model) ||
		(effort.length && !/^model_reasoning_effort="(?:minimal|low|medium|high|xhigh)"$/.test(effort[1] ?? '')) ||
		argv.length !== expected.length || argv.some((arg, offset) => arg !== expected[offset])) {
		throw new TypeError('Invalid governed task invocation');
	}
	return [...prefix, model, ...effort, '--output-schema', '/schema.json', '--output-last-message', '/artifacts/final.json', '-'];
}

/** Fixed task isolation profile; callers cannot supply workspace or extra mounts. */
export function buildTaskSandbox(files: TaskSandboxFiles) {
	const bridgePort = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(files.bridgeUrl)?.[1];
	if (!fs.statSync(webPkiBundle).isFile()) throw new TypeError('Web PKI bundle is required');
	if (!bridgePort || Number(bridgePort) > 65535 || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(files.version) ||
		![files.binary, files.companion, files.ca, files.proxySocket, files.bridgeSocket].every(file => path.isAbsolute(file)) ||
		files.proxySocket === files.bridgeSocket || ![files.proxySocket, files.bridgeSocket].every(file => fs.lstatSync(file).isSocket())) {
		throw new TypeError('Invalid task sandbox inputs');
	}
	const hostNet = fs.readlinkSync('/proc/self/ns/net');
	const node = fs.realpathSync(process.execPath);
	const mounts = { ...files, hostNet, node, bridgePort };
	return (argv: readonly string[], scratch: string, observation?: string): PilotSandboxCommand => {
		if (!path.isAbsolute(scratch) || observation !== path.join(scratch, 'model-observation.jsonl')) {
			throw new TypeError('Invalid governed task invocation');
		}
		return command({ ...mounts, scratch, observation }, taskArgv(argv, scratch));
	};
}
