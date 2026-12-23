import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startPilotTaskBridgeRelay } from './pilot-task-bridge-relay.ts';

test('relays only to the loopback MCP socket and closes outstanding peers when fenced', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-task-relay-'));
	const socketPath = path.join(root, 'mcp.sock');
	const upstream = createServer(socket => socket.write('test-only'));
	const signal = new AbortController();
	let relay;
	t.after(async () => { await relay?.close(); upstream.close(); fs.rmdirSync(root); });
	upstream.listen(0, '127.0.0.1');
	await once(upstream, 'listening');
	relay = await startPilotTaskBridgeRelay(socketPath, `http://127.0.0.1:${upstream.address().port}/mcp`, signal.signal);
	const client = createConnection(socketPath);
	const [bytes] = await once(client, 'data');
	assert.equal(bytes.toString(), 'test-only');
	const closed = once(client, 'close');
	signal.abort();
	await Promise.all([closed, relay.close()]);
	assert.equal(fs.existsSync(socketPath), false);
});

test('rejects invalid endpoints and an already aborted relay before creating a socket', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-task-relay-denied-'));
	t.after(() => fs.rmdirSync(root));
	const file = path.join(root, 'mcp.sock');
	for (const url of ['', 'https://127.0.0.1:1234/mcp', 'http://example.invalid:1234/mcp']) {
		await assert.rejects(startPilotTaskBridgeRelay(file, url, new AbortController().signal), /local MCP endpoint/);
	}
	await assert.rejects(startPilotTaskBridgeRelay(file, 'http://127.0.0.1:1234/mcp', AbortSignal.abort()), { name: 'AbortError' });
	assert.deepEqual(fs.readdirSync(root), []);
});
