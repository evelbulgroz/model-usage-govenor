import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startPilotConnectRelay } from './pilot-connect-relay.ts';

const target = 'api.openai.com:443';
const connect = (authority = target, header = '') =>
	`CONNECT ${authority} HTTP/1.1\r\nHost: ${target}\r\n${header}\r\n`;

async function setup(t, overrides = {}) {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-connect-test-'));
	const controller = new AbortController();
	let relay;
	t.after(async () => {
		await relay?.close();
		fs.rmdirSync(stateDir);
	});
	relay = await startPilotConnectRelay({
		stateDir, signal: controller.signal, maxTunnels: 1, idleTimeoutMs: 2000, ...overrides,
	});
	return { relay, controller };
}

async function client(t, socketPath, bytes) {
	const socket = createConnection(socketPath);
	socket.setEncoding('utf8');
	socket.setTimeout(3000, () => socket.destroy(new Error('CONNECT test timed out')));
	t.after(() => socket.destroy());
	await once(socket, 'connect');
	const reply = once(socket, 'data');
	socket.write(bytes);
	const [headers] = await reply;
	return { socket, headers };
}

test('CONNECT only dials the pinned vendor and passes opaque bytes; further tunnels are denied', async t => {
	const upstream = createServer(socket => socket.on('data', data => socket.write(data)));
	upstream.listen(0, '127.0.0.1');
	await once(upstream, 'listening');
	t.after(() => { upstream.close(); });
	const dialed = [];
	const { relay } = await setup(t, { dial(host, port) {
		dialed.push([host, port]);
		return createConnection(upstream.address().port, '127.0.0.1');
	} });
	const { socket, headers } = await client(t, relay.socketPath, connect());
	assert.equal(headers, 'HTTP/1.1 200 Connection Established\r\n\r\n');
	const echo = once(socket, 'data');
	socket.write('opaque tunnel bytes');
	assert.deepEqual(await echo, ['opaque tunnel bytes']);
	assert.match((await client(t, relay.socketPath, connect())).headers, /^HTTP\/1\.1 429 /u);
	assert.deepEqual(dialed, [['api.openai.com', 443]]);
});

test('other hosts, ambiguous authorities, headers with credentials and plaintext HTTP never dial', async t => {
	const { relay } = await setup(t, { dial() { assert.fail('denied input reached the transport'); } });
	for (const request of [
		connect('chatgpt.com:443'), connect('github.com:443'), connect('api.openai.com:444'),
		connect('api.openai.com.:443'), connect('API.OPENAI.COM:443'), connect('127.0.0.1:443'),
		connect('api.openai.com:443@github.com:443'),
		connect(target, 'Authorization: Bearer synthetic\r\n'),
		connect(target, 'Proxy-Authorization: Basic synthetic\r\n'),
		connect(target, 'Content-Length: 1\r\n') + 'x',
		connect() + 'unexpected queued bytes',
		'CONNECT api.openai.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n',
		'GET https://api.openai.com/v1/responses HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n',
	]) {
		assert.match((await client(t, relay.socketPath, request)).headers, /^HTTP\/1\.1 403 /u, request);
	}
});

test('dial failures return a redacted error and do not retry an admitted tunnel', async t => {
	let attempts = 0;
	const { relay } = await setup(t, { dial() {
		attempts++;
		throw new Error('synthetic private upstream detail');
	} });
	const { headers } = await client(t, relay.socketPath, connect());
	assert.match(headers, /^HTTP\/1\.1 502 /u);
	assert.doesNotMatch(headers, /private upstream detail/u);
	assert.match((await client(t, relay.socketPath, connect())).headers, /^HTTP\/1\.1 429 /u);
	assert.equal(attempts, 1);
});

test('abort closes the admitted tunnel, upstream, and private listener', async t => {
	const upstream = createServer();
	upstream.listen(0, '127.0.0.1');
	await once(upstream, 'listening');
	t.after(() => { upstream.close(); });
	const incoming = once(upstream, 'connection');
	const { relay, controller } = await setup(t, {
		dial: () => createConnection(upstream.address().port, '127.0.0.1'),
	});
	const { socket, headers } = await client(t, relay.socketPath, connect());
	assert.match(headers, /^HTTP\/1\.1 200 /u);
	const [peer] = await incoming;
	peer.resume();
	const disconnected = once(socket, 'close');
	const upstreamDisconnected = once(peer, 'close');
	controller.abort();
	await Promise.all([disconnected, upstreamDisconnected, relay.close()]);
	assert.equal(fs.existsSync(relay.socketPath), false);
});

test('no listener is opened for an expired signal or incomplete admission limits', async t => {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-connect-test-'));
	t.after(() => fs.rmdirSync(stateDir));
	const options = { stateDir, signal: AbortSignal.abort(), maxTunnels: 1, idleTimeoutMs: 100, dial: () => assert.fail() };
	await assert.rejects(startPilotConnectRelay(options), { name: 'AbortError' });
	await assert.rejects(startPilotConnectRelay({ ...options, maxTunnels: 0 }), TypeError);
	await assert.rejects(startPilotConnectRelay({ ...options, dial: null }), TypeError);
	assert.deepEqual(fs.readdirSync(stateDir), []);
});
