import { request } from 'node:https';
import type { PolicyRoute } from '../policy/policy-route-catalog.ts';
import { PILOT_CONNECT_VENDOR } from './pilot-connect-relay.ts';

const baseUrl = `https://${PILOT_CONNECT_VENDOR.host}/v1`;
const endpoint = `${baseUrl}/chat/completions`;
const responseLimit = 1_048_576;
export const smokeNetwork = Symbol('pilot-smoke-network');
export type SmokeNetwork = { ca: Buffer; apiKey: string };

export function isPilotSmokeApiRoute(route: Pick<PolicyRoute, 'provider' | 'canonicalVendor' | 'baseUrl' | 'credentialEnv'>): boolean {
	return route.provider === 'openai-compatible' && route.canonicalVendor === 'openai' &&
		route.baseUrl === baseUrl && route.credentialEnv === 'OPENAI_API_KEY';
}

export function readPilotSmokeCredentials(env: NodeJS.ProcessEnv = process.env) {
	const apiKey = env.OPENAI_API_KEY;
	const codexKey = env.CODEX_API_KEY;
	const valid = (key: string | undefined): key is string => typeof key === 'string' && /^[\x21-\x7e]{8,4096}$/u.test(key);
	if (!valid(apiKey) || !valid(codexKey) || apiKey === codexKey) {
		throw new Error('Smoke requires distinct dedicated OPENAI_API_KEY and CODEX_API_KEY credentials');
	}
	return { apiKey, codexKey };
}

export function pilotSmokeFetch(ca: Buffer): typeof fetch {
	return fixedPilotFetch(ca, endpoint, true);
}

export function pilotTaskFetch(ca: Buffer, role: 'implementation' | 'qa'): typeof fetch {
	return fixedPilotFetch(ca, role === 'implementation' ? endpoint : 'https://api.x.ai/v1/responses', false);
}

function fixedPilotFetch(ca: Buffer, endpoint: string, smoke: boolean): typeof fetch {
	return async (url, init) => {
		if (url !== endpoint || init?.method !== 'POST' || init.redirect !== 'error' || typeof init.body !== 'string' ||
			!init.signal || Buffer.byteLength(init.body) > responseLimit) {
			throw new TypeError(smoke ? 'Invalid smoke API request' : 'Invalid task API request');
		}
		return new Promise<Response>((resolve, reject) => {
			const req = request(endpoint, {
				method: 'POST', ca, rejectUnauthorized: true, agent: false, signal: init.signal ?? undefined,
				headers: { ...Object.fromEntries(new Headers(init.headers)), 'content-length': Buffer.byteLength(init.body as string) },
			}, res => {
				const status = res.statusCode ?? 0;
				if (status < 200 || (status >= 300 && status < 400)) {
					res.destroy();
					reject(new Error(smoke ? 'Unexpected smoke API response status' : 'Unexpected task API response status'));
					return;
				}
				const chunks: Buffer[] = [];
				let size = 0;
				res.on('error', reject);
				res.on('data', (chunk: Buffer) => {
					size += chunk.length;
					if (size > responseLimit) res.destroy(new Error('Pilot API response exceeded its size limit'));
					else chunks.push(chunk);
				});
				res.on('end', () => {
					try {
						const headers = new Headers();
						for (const name of smoke ? ['x-request-id'] : ['x-request-id', 'x-grok-request-id', 'retry-after']) {
							const value = res.headers[name];
							if (typeof value === 'string') headers.set(name, value);
						}
						resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), {
							status, headers,
						}));
					} catch (error) {
						reject(error);
					}
				});
			});
			req.on('error', reject);
			req.end(init.body);
		});
	};
}
