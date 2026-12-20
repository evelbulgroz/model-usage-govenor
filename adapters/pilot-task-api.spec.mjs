import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { bindPilotTaskApiRequest } from '../governor/pilot-live-task.ts';
import { loadPolicy } from '../policy/policy.ts';
import { request } from '../testing/live-adapters-test-support.mjs';
import { baseRequest } from '../testing/test-support.mjs';
import { pilotTaskApiRoutes, pilotTaskApiAdapters, readPilotTaskCredentials } from './pilot-task-api.ts';

const readPolicy = () => loadPolicy({ policyPath: loadPolicy.DEFAULT_BUNDLED_POLICY_PATH, localPolicyPath: null, machineLocalPolicyPath: null });
const env = { OPENAI_API_KEY: 'synthetic-api', CODEX_API_KEY: 'synthetic-codex', XAI_API_KEY: 'synthetic-review' };

test('requires metered, exact provider routes and distinct credential slots', () => {
	const policy = readPolicy();
	const { apiRoute, qaRoute } = pilotTaskApiRoutes(policy);
	assert.equal(apiRoute.model, 'gpt-6.2-sol');
	assert.equal(qaRoute.model, 'grok-4.7');
	for (const change of [{ baseUrl: 'https://other.invalid/v1' }, { credentialEnv: 'OTHER_KEY' },
		{ metered: false }, { model: 'grok-4.6' }]) {
		assert.throws(() => pilotTaskApiRoutes({
			...policy, routes: policy.routes.map(route => route.id === qaRoute.id ? { ...route, ...change } : route),
		}), /Live task/);
	}
	for (const qaKey of [undefined, '', env.OPENAI_API_KEY, env.CODEX_API_KEY]) {
		assert.throws(() => readPilotTaskCredentials({ ...env, XAI_API_KEY: qaKey }), /distinct dedicated/);
	}
});

test('implementation and QA use different fixed HTTPS origins with TLS verification and no redirect', async t => {
	const ca = Buffer.from('offline-trust-fixture');
	const seen = [];
	let redirect = false;
	const outgoing = t.mock.method(https, 'request', (endpoint, options, receive) => {
		assert.equal(options.ca, ca);
		assert.equal(options.rejectUnauthorized, true);
		assert.equal(options.agent, false);
		const req = new EventEmitter();
		req.end = body => {
			seen.push([endpoint, JSON.parse(body).model, options.headers.authorization]);
			const xai = endpoint === 'https://api.x.ai/v1/responses';
			const res = Object.assign(new EventEmitter(), {
				statusCode: redirect ? 307 : 200,
				headers: xai ? { 'x-grok-request-id': 'qa-fixture' } : { 'x-request-id': 'api-fixture' },
				destroy() {},
			});
			receive(res);
			if (redirect) return;
			res.emit('data', Buffer.from(JSON.stringify(xai ? {
				output: [{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }],
				usage: { input_tokens: 10, output_tokens: 2 },
			} : {
				model: 'gpt-6.2-sol', choices: [{ message: { content: '{"ok":true}' } }],
				usage: { prompt_tokens: 10, completion_tokens: 2 },
			})));
			res.emit('end');
		};
		return req;
	});
	syncBuiltinESMExports();
	t.after(() => { outgoing.mock.restore(); syncBuiltinESMExports(); });
	const routes = pilotTaskApiRoutes(readPolicy());
	const adapters = pilotTaskApiAdapters(routes, ca, readPilotTaskCredentials(env));
	assert.equal((await adapters.get(routes.apiRoute.id).execute(request())).status, 'succeeded');
	assert.equal((await adapters.get(routes.qaRoute.id).execute(request())).status, 'succeeded');
	assert.deepEqual(seen, [
		['https://api.openai.com/v1/chat/completions', 'gpt-6.2-sol', 'Bearer synthetic-api'],
		['https://api.x.ai/v1/responses', 'grok-4.7', 'Bearer synthetic-review'],
	]);
	redirect = true;
	assert.equal((await adapters.get(routes.qaRoute.id).execute(request())).status, 'failed');
	assert.equal(outgoing.mock.callCount(), 3);
});

test('only registered API runs may implement, and QA explicitly excludes the implementation vendor', () => {
	const request = baseRequest({ runId: 'approved-api', attribution: { phase: 'implementation' } });
	const qa = baseRequest({
		runId: 'approved-codex', profile: 'critic-review', attribution: { phase: 'qa' },
		routingConstraints: { requiredCapabilities: ['structured-output'], excludedVendors: ['openai'] },
	});
	const registration = { members: [
		{ runId: request.runId, phase: 'implementation', profile: request.profile, routeId: 'openai-compatible-quality', mode: 'api-call' },
		{ runId: qa.runId, phase: 'qa', profile: qa.profile, routeId: 'xai-grok-quality', mode: 'api-call' },
	] };
	assert.equal(bindPilotTaskApiRequest(request, registration).routeId, 'openai-compatible-quality');
	assert.equal(bindPilotTaskApiRequest(qa, registration).routeId, 'xai-grok-quality');
	for (const bad of [null, { ...request, runId: 'approved-codex' }, { ...qa, routingConstraints: {} }]) {
		assert.throws(() => bindPilotTaskApiRequest(bad, registration));
	}
});
