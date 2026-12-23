import { ModelUsageError } from './errors.ts';
import { IDENTIFIER, closed, ensureLower, object, required, safeInteger, string } from './policy-field-validators.ts';
import type { PolicyRoute } from './policy-route-catalog.ts';

export interface SegmentProfile {
	consumer: string;
	routeId: string;
	kind: 'cli-segment';
	accountingMode: 'estimated-segment-cost';
	enabled: boolean;
	pricingApiRouteId: string;
	runtimeDigest: string;
	credentialMode: 'dedicated-api-key';
	maxDurationMs: number;
	maxBridgeCalls: number;
	reservationMicrousd: number;
	runMaxSegments: number;
	runMaxDurationMs: number;
	runMaxCostMicrousd: number;
}

export interface SegmentPolicy {
	accountingMode: 'segmented';
	instanceMaxSegments: number;
	instanceMaxConcurrentSegments: number;
	profiles: Record<string, SegmentProfile>;
}

const ROOT = new Set(['accountingMode', 'instanceMaxSegments', 'instanceMaxConcurrentSegments', 'profiles']);
const NUMERIC = ['maxDurationMs', 'maxBridgeCalls', 'reservationMicrousd', 'runMaxSegments', 'runMaxDurationMs', 'runMaxCostMicrousd'] as const;
const PROFILE = new Set([
	'consumer', 'routeId', 'kind', 'accountingMode', 'enabled', 'pricingApiRouteId', 'runtimeDigest', 'credentialMode', ...NUMERIC,
]);

export function validateSegmentPolicy(input: unknown, apiRoutes: readonly PolicyRoute[], apiProfileIds: readonly string[]): void {
	const root = object(input, 'policy.segments');
	closed(root, ROOT, 'policy.segments');
	required(root, ROOT, 'policy.segments');
	if (root.accountingMode !== 'segmented') throw new TypeError('CLI profiles require segmented accounting');
	safeInteger(root.instanceMaxSegments, 'segments.instanceMaxSegments');
	safeInteger(root.instanceMaxConcurrentSegments, 'segments.instanceMaxConcurrentSegments');
	const routeIds = new Set(apiRoutes.map(route => route.id));
	for (const [id, inputProfile] of Object.entries(object(root.profiles, 'segments.profiles'))) {
		string(id, 'segment profile id', IDENTIFIER);
		if (apiProfileIds.includes(id)) throw new TypeError('Segment profile collides with an API profile');
		const profile = object(inputProfile, `segments.profiles.${id}`);
		closed(profile, PROFILE, 'segment profile');
		required(profile, PROFILE, 'segment profile');
		for (const key of ['consumer', 'routeId', 'pricingApiRouteId'] as const) string(profile[key], key, IDENTIFIER);
		string(profile.runtimeDigest, 'runtimeDigest', /^[a-f0-9]{64}$/);
		if (routeIds.has(String(profile.routeId))) throw new TypeError('Duplicate API or segment route ID');
		routeIds.add(String(profile.routeId));
		if (profile.kind !== 'cli-segment' || profile.accountingMode !== 'estimated-segment-cost' ||
			profile.credentialMode !== 'dedicated-api-key' || typeof profile.enabled !== 'boolean') {
			throw new TypeError('Invalid Codex segment profile mode');
		}
		const meter = apiRoutes.find(route => route.id === profile.pricingApiRouteId);
		if (meter?.canonicalVendor !== 'openai' || !meter.metered || meter.pricing.status !== 'known' ||
			(meter.pricing.fixedRequestMicrousd ?? 0) !== 0) {
			throw new TypeError('Segment pricing requires known metered OpenAI rates');
		}
		for (const key of NUMERIC) safeInteger(profile[key], key, { positive: true });
		const { maxDurationMs, runMaxDurationMs, reservationMicrousd, runMaxCostMicrousd } = profile as unknown as SegmentProfile;
		if (maxDurationMs > 3_600_000 || runMaxDurationMs > 86_400_000 ||
			maxDurationMs > runMaxDurationMs || reservationMicrousd > runMaxCostMicrousd) {
			throw new TypeError('Segment ceilings are inconsistent or outside safety limits');
		}
	}
}

export function mergeSegmentPolicy(parent: SegmentPolicy | undefined, input: unknown): SegmentPolicy {
	if (!parent) throw new ModelUsageError('ERR_LIMIT_ESCALATION_FORBIDDEN', 'Local policy adds segments');
	const override = object(input, 'localPolicy.segments');
	closed(override, new Set(['instanceMaxSegments', 'instanceMaxConcurrentSegments', 'profiles']), 'localPolicy.segments');
	const result = structuredClone(parent);
	for (const key of ['instanceMaxSegments', 'instanceMaxConcurrentSegments'] as const) {
		if (override[key] !== undefined) result[key] = ensureLower(override[key], parent[key], `segments.${key}`);
	}
	if (override.profiles !== undefined) {
		for (const [id, value] of Object.entries(object(override.profiles, 'local segment profiles'))) {
			const target = Object.hasOwn(result.profiles, id) ? result.profiles[id] : undefined;
			if (!target) throw new ModelUsageError('ERR_LIMIT_ESCALATION_FORBIDDEN', 'Local policy adds a segment profile');
			const fields = object(value, 'local segment profile');
			closed(fields, new Set([...NUMERIC, 'enabled']), 'local segment profile');
			if (fields.enabled !== undefined) {
				if (fields.enabled !== false) throw new ModelUsageError('ERR_LIMIT_ESCALATION_FORBIDDEN', 'Local policy enables a segment');
				target.enabled = false;
			}
			for (const key of NUMERIC) {
				if (fields[key] !== undefined) target[key] = ensureLower(fields[key], target[key], `segments.${key}`);
			}
		}
	}
	return result;
}
