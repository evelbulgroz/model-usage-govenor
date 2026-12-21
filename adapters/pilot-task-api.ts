import { OpenAICompatibleModelAdapter } from './openai-compatible.ts';
import { isPilotSmokeApiRoute, pilotTaskFetch, readPilotSmokeCredentials } from './pilot-smoke-https.ts';
import { XaiModelAdapter } from './xai.ts';
import type { ModelUsagePolicy } from '../policy/policy-validation.ts';

export const PILOT_TASK_ROUTES = Object.freeze({
	implementation: Object.freeze({ routeId: 'openai-compatible-quality', profile: 'agent-sdlc-default', model: 'gpt-6.2-sol', vendor: 'openai' }),
	codex: Object.freeze({ routeId: 'codex', profile: 'agent-sdlc-default', model: 'gpt-6.2-sol', vendor: 'openai' }),
	qa: Object.freeze({ routeId: 'xai-grok-quality', profile: 'critic-review', model: 'grok-4.7', vendor: 'xai' }),
});

export function pilotTaskApiRoutes(policy: Readonly<ModelUsagePolicy>) {
	const { implementation, qa } = PILOT_TASK_ROUTES;
	const find = (pin: typeof implementation | typeof qa) => {
		const route = policy.routes.find(({ id }) => id === pin.routeId);
		const profile = policy.profiles[pin.profile];
		if (!route?.enabled || !route.metered || route.model !== pin.model || route.canonicalVendor !== pin.vendor ||
			route.pricing.status !== 'known' || !['governed', 'governed-conservative'].includes(route.classification) ||
			!['structured-output', 'usage', 'abort', 'request-id'].every(capability => route.capabilities.includes(capability)) ||
			profile?.consumer !== 'agent-sdlc' || !profile.routeIds.includes(pin.routeId)) {
			throw new TypeError('Live task route is not eligible under the pinned policy');
		}
		return route;
	};
	const apiRoute = find(implementation);
	const qaRoute = find(qa);
	if (!isPilotSmokeApiRoute(apiRoute) || apiRoute.reasoning?.effort !== 'low' ||
		qaRoute.provider !== 'xai' || qaRoute.baseUrl !== 'https://api.x.ai/v1' || qaRoute.credentialEnv !== 'XAI_API_KEY') {
		throw new TypeError('Live task policy does not pin the expected provider origins and credentials');
	}
	return { apiRoute, qaRoute };
}

export function readPilotTaskCredentials(env: NodeJS.ProcessEnv = process.env) {
	const { apiKey, codexKey } = readPilotSmokeCredentials(env);
	const qaKey = env.XAI_API_KEY;
	if (typeof qaKey !== 'string' || !/^[\x21-\x7e]{8,4096}$/u.test(qaKey) || qaKey === apiKey || qaKey === codexKey) {
		throw new TypeError('Live task QA requires a distinct dedicated XAI_API_KEY credential');
	}
	return { apiKey, codexKey, qaKey };
}

export function pilotTaskApiAdapters(
	routes: ReturnType<typeof pilotTaskApiRoutes>, ca: Buffer, credentials: ReturnType<typeof readPilotTaskCredentials>,
) {
	const apiFetch = pilotTaskFetch(ca, 'implementation');
	const apiKey = credentials.apiKey;
	const authenticatedFetch: typeof fetch = (url, init) => {
		if (new Headers(init?.headers).get('authorization') !== `Bearer ${apiKey}`) {
			throw new TypeError('Live task implementation request requires the dedicated API credential');
		}
		return apiFetch(url, init);
	};
	return new Map<string, OpenAICompatibleModelAdapter | XaiModelAdapter>([
		[routes.apiRoute.id, new OpenAICompatibleModelAdapter(routes.apiRoute, {
			fetchImpl: authenticatedFetch, rejectRedirects: true, env: { OPENAI_API_KEY: apiKey },
		})],
		[routes.qaRoute.id, new XaiModelAdapter(routes.qaRoute, {
			fetchImpl: pilotTaskFetch(ca, 'qa'), rejectRedirects: true, env: { XAI_API_KEY: credentials.qaKey },
		})],
	]);
}
