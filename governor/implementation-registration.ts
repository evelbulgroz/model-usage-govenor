import { registerBinding } from '../ledger/implementation-ledger.ts';
import type { ModelUsageLedger } from '../ledger/ledger.ts';
import { ModelUsageError } from '../policy/errors.ts';
import { bindingDigest, validateImplementationBinding, type ImplementationRunBinding,
	type PriorImplementationRunOperation } from '../policy/implementation-contract.ts';
import { validateRunId } from '../policy/operation-request.ts';
import { deepFreeze } from '../policy/policy-field-validators.ts';
import type { PolicyRoute } from '../policy/policy-route-catalog.ts';
import type { loadPolicy } from '../policy/policy.ts';
import type { CodexRuntime } from './codex-runtime.ts';

export interface ImplementationRegistrationAuthority {
	authorizeRun(binding: Readonly<ImplementationRunBinding>): boolean | Promise<boolean>;
	authorizePriorOperations?(
		binding: Readonly<ImplementationRunBinding>, operations: readonly Readonly<PriorImplementationRunOperation>[],
	): boolean | Promise<boolean>;
}

function apiRuntimeDigest(route: Readonly<PolicyRoute>): string {
	return bindingDigest({ protocol: 'governed-api-1.0.0', route });
}

export function createImplementationRegistration({
	authority, ledger, load, runtime, hasBridge, assertWritable,
}: {
	authority: ImplementationRegistrationAuthority;
	ledger: ModelUsageLedger;
	load: () => ReturnType<typeof loadPolicy>;
	runtime: CodexRuntime | undefined;
	hasBridge: boolean;
	assertWritable: () => void;
}) {
	async function registerImplementationRun(input: unknown) {
		assertWritable();
		const binding = validateImplementationBinding(structuredClone(input));
		if (await authority.authorizeRun(deepFreeze(binding)) !== true) throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED',
			'Run registration is not authorized', { reason: 'implementation-authority' });
		const policy = load();
		const profile = Object.hasOwn(policy.segments?.profiles ?? {}, binding.profile) ? policy.segments?.profiles[binding.profile] : undefined;
		const apiProfile = Object.hasOwn(policy.profiles, binding.profile) ? policy.profiles[binding.profile] : undefined;
		const apiRoute = policy.routes.find(route => route.id === binding.routeId && route.enabled && route.metered);
		const history = ledger.readEnvelope(binding.runId);
		if (binding.policyDigest !== bindingDigest(policy) ||
			binding.criticProfiles.some(id => !Object.hasOwn(policy.profiles, id) || policy.profiles[id].consumer !== binding.consumer) ||
			(binding.transport === 'cli-segment' ? !profile?.enabled || profile.consumer !== binding.consumer ||
				profile.routeId !== binding.routeId || profile.credentialMode !== binding.credentialMode || profile.runtimeDigest !== binding.runtimeDigest
				: binding.credentialMode !== 'dedicated-api-key' || apiProfile?.consumer !== binding.consumer || !apiProfile.routeIds.includes(binding.routeId) ||
					!apiRoute || (binding.runtimeDigest !== apiRuntimeDigest(apiRoute) &&
						history?.implementation?.digest !== bindingDigest(binding)))) {
			throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Implementation run does not match policy', { reason: 'implementation-binding' });
		}
		let authorizedHistoryDigest: string | undefined;
		if (history && !history.implementation) {
			const operations = Object.entries(history.operations).map(([operationId, op]) =>
				({ operationId, consumer: op.consumer, profile: op.profile }));
			const nonImplementation = ({ consumer, profile }: { consumer: string; profile: string }) =>
				consumer === binding.consumer && binding.criticProfiles.includes(profile);
			if (!operations.every(nonImplementation) || !history.attempts.every(nonImplementation) ||
				(operations.length && await authority.authorizePriorOperations?.(binding, deepFreeze(operations)) !== true)) {
				throw new ModelUsageError('ERR_BUDGET_RESERVATION_DENIED', 'Existing run has unqualified operations',
					{ reason: 'implementation-history-authority' });
			}
			authorizedHistoryDigest = bindingDigest(history);
		}
		return registerBinding(ledger, binding, policy, authorizedHistoryDigest);
	}

	function assessImplementationRoute(input: { routeId: string; consumer: string; profile: string; runId?: string }) {
		const policy = load();
		const existing = input.runId === undefined ? undefined : ledger.readEnvelope(validateRunId(input.runId));
		const existingRunDeadlineAtMs = existing ? Date.parse(existing.runDeadlineAt) : null;
		const profile = Object.hasOwn(policy.segments?.profiles ?? {}, input.profile) ? policy.segments?.profiles[input.profile] : undefined;
		const matched = profile?.routeId === input.routeId && profile.consumer === input.consumer;
		let installed: ReturnType<CodexRuntime['assess']> | undefined;
		try {
			if (matched && profile.enabled) {
				runtime?.verifyIsolation?.();
				installed = runtime?.assess();
			}
		} catch {}
		const api = Object.hasOwn(policy.profiles, input.profile) ? policy.profiles[input.profile] : undefined;
		const apiRoute = policy.routes.find(route => route.id === input.routeId);
		if (api?.consumer === input.consumer && api.routeIds.includes(input.routeId) && apiRoute?.enabled && apiRoute.metered) {
			return {
				schemaVersion: '1.0.0' as const, eligible: true, reason: null, transport: 'api-call' as const,
				policyDigest: bindingDigest(policy), policyVersion: policy.schemaVersion,
				runtimeDigest: apiRuntimeDigest(apiRoute), existingRunDeadlineAtMs,
				capabilities: { edits: ['create-text', 'replace-text'], verification: 'engine-check-id', accounting: 'metered-api' },
				limits: structuredClone(api.limits),
			};
		}
		const reason = !matched || !profile.enabled ? 'route-not-eligible'
			: !installed || !hasBridge || installed.digest !== profile.runtimeDigest ? 'runtime-unqualified'
				: !installed.credentialAvailable ? 'credentials-unavailable' : null;
		return {
			schemaVersion: '1.0.0' as const, eligible: reason === null, reason, transport: 'cli-segment' as const,
			policyDigest: bindingDigest(policy), policyVersion: policy.schemaVersion,
			existingRunDeadlineAtMs,
			runtimeDigest: matched ? profile.runtimeDigest : null,
			capabilities: matched ? { edits: ['create-text', 'replace-text'], verification: 'engine-check-id', accounting: 'estimated-segment-cost' } : null,
			limits: matched ? {
				maxDurationMs: profile.maxDurationMs, maxBridgeCalls: profile.maxBridgeCalls, reservationMicrousd: profile.reservationMicrousd,
				runMaxSegments: profile.runMaxSegments, runMaxDurationMs: profile.runMaxDurationMs, runMaxCostMicrousd: profile.runMaxCostMicrousd,
			} : null,
		};
	}

	return { registerImplementationRun, assessImplementationRoute };
}
