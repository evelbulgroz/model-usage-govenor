/**
 * Package root entrypoint barrel re-exporting the public governor facade.
 */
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
export { createImplementationGovernor, type ImplementationGovernorOptions, type TaskSegmentRequest } from './governor/implementation-governor.ts';
export { inspectCodexInstallation, type TaskSegmentBridgeProvider, type CodexRuntimeConfiguration } from './governor/codex-runtime.ts';
export {
	taskSegmentEndpointDigest, taskSegmentLeaseDigest, type ImplementationBindingRef, type ImplementationRunBinding,
	type PriorImplementationRunOperation, type TaskSegmentBridgeLease, type BridgeDrainAcknowledgement,
} from './policy/implementation-contract.ts';
