import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { isPilotSmokeApiRoute, pilotSmokeFetch, readPilotSmokeCredentials } from './pilot-smoke-https.ts';

const url = 'https://api.openai.com/v1/chat/completions';
const init = { method: 'POST', redirect: 'error', signal: new AbortController().signal, body: '{}' };

test('accepts only the fixed vendor route and credential slot', () => {
	const route = { provider: 'openai-compatible', canonicalVendor: 'openai',
		baseUrl: 'https://api.openai.com/v1', credentialEnv: 'OPENAI_API_KEY' };
	assert.equal(isPilotSmokeApiRoute(route), true);
	for (const override of [
		{ baseUrl: 'https://example.test/v1' }, { baseUrl: 'https://api.openai.com/v2' }, { baseUrl: undefined },
		{ provider: 'xai' }, { canonicalVendor: 'xai' }, { credentialEnv: 'CODEX_API_KEY' },
	]) assert.equal(isPilotSmokeApiRoute({ ...route, ...override }), false);
});

test('reads only distinct dedicated credentials and rejects absent or malformed values', () => {
	const env = { OPENAI_API_KEY: 'synthetic-api', CODEX_API_KEY: 'synthetic-codex' };
	assert.deepEqual(readPilotSmokeCredentials(env), { apiKey: env.OPENAI_API_KEY, codexKey: env.CODEX_API_KEY });
	for (const override of [{ CODEX_API_KEY: undefined }, { CODEX_API_KEY: env.OPENAI_API_KEY }, { OPENAI_API_KEY: '' }]) {
		assert.throws(() => readPilotSmokeCredentials({ ...env, ...override }), /distinct dedicated/);
	}
});

test('refuses widened destination and malformed requests before opening a connection', async t => {
	const request = t.mock.method(https, 'request', () => assert.fail('unexpected connection'));
	syncBuiltinESMExports();
	t.after(() => { request.mock.restore(); syncBuiltinESMExports(); });
	const send = pilotSmokeFetch(Buffer.from('test trust bundle'));
	for (const [target, options] of [
		['https://example.test/v1/chat/completions', init],
		[url, undefined], [url, { ...init, body: null }], [url, { ...init, redirect: 'follow' }],
	]) await assert.rejects(send(target, options), /Invalid smoke API request/);
});

test('pins TLS and does not follow redirects or retry failed connections', async t => {
	const ca = Buffer.from('test trust bundle');
	let status = 200;
	let calls = 0;
	const request = t.mock.method(https, 'request', (destination, options, receive) => {
		calls++;
		assert.equal(destination, url);
		assert.equal(options.ca, ca);
		assert.equal(options.rejectUnauthorized, true);
		assert.equal(options.agent, false);
		assert.equal(options.signal, init.signal);
		const req = new EventEmitter();
		req.end = body => {
			assert.equal(body, '{}');
			if (status === 0) {
				req.emit('error', new Error('synthetic transport failure'));
				return;
			}
			const res = Object.assign(new EventEmitter(), {
				statusCode: status, headers: { 'x-request-id': 'req_fixture', location: 'https://example.test/' },
				destroy() {},
			});
			receive(res);
			if (status === 200) {
				res.emit('data', Buffer.from('{"model":"fixture"}'));
				res.emit('end');
			}
		};
		return req;
	});
	syncBuiltinESMExports();
	t.after(() => { request.mock.restore(); syncBuiltinESMExports(); });
	const send = pilotSmokeFetch(ca);
	const response = await send(url, init);
	assert.equal(response.headers.get('x-request-id'), 'req_fixture');
	assert.deepEqual(await response.json(), { model: 'fixture' });
	status = 307;
	await assert.rejects(send(url, init), /Unexpected smoke API response status/);
	status = 0;
	await assert.rejects(send(url, init), /synthetic transport failure/);
	assert.equal(calls, 3);
});
