/**
 * Package root entrypoint barrel re-exporting the public governor facade.
 */
import { digest } from './ledger/ledger-pilot-records.ts';
import { loadPolicy } from './policy/policy.ts';

export {
	assertStrictModeSchemaCompleteness,
	assessReservation,
	executeOperation,
	validateSchemaDefinition,
	type ExecuteOperationOptions,
	type GovernorOptions,
	type GovernorResult,
	type StructuredOutputSchema,
} from './governor/governor.ts';
export type { PilotApiBinding } from './governor/pilot-api-binding.ts';

export const PILOT_API_VERSION = '1.0.0';

export function pilotEffectivePolicyHash(options?: Parameters<typeof loadPolicy>[0]): string {
	return digest(loadPolicy(options));
}
