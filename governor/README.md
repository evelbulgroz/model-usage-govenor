# Governor Execution & Failover (`packages/model-usage/governor/`)

Orchestrates governed model operations from pre-dispatch budget reservation through physical provider dispatch, failure-aware failover, structured-output validation, and durable attempt reconciliation.

## Key Files & Entrypoints

- `packages/model-usage/governor/governor.ts` — Public facade exporting `executeOperation`, `assessReservation`, `validateSchemaDefinition`, and `assertStrictModeSchemaCompleteness` (re-exported by the package root barrel `packages/model-usage/governor.ts`).
- `packages/model-usage/governor/governor-reservation.ts` — Route candidate resolution, worst-case reservation sizing (`reservationChargeForRoute`), durable replay lookup, and dry-run `assessReservation`.
- `packages/model-usage/governor/governor-attempt.ts` — Physical attempt dispatch (`dispatchAttempt`), linked abort/timeout signals, failure outcome classification (`classifyAttemptOutcome`), and failover deadline budgeting (`reservedFailoverTimeMs`).
- `packages/model-usage/governor/governor-result.ts` — `GovernorResult` assembly and counterfactual Tier-2 cost calculation (`calculateCounterfactualTier2Cost`).
- `packages/model-usage/governor/circuit-breaker.ts` — Cross-process `ProviderCircuitBreaker` (`tools/.model-usage/provider-circuit.json`) enforcing cooldowns and retry schedules after provider failures.
- `packages/model-usage/governor/diagnostics.ts` — Redacted malformed-output diagnostic capture (`tools/.model-usage/diagnostics/<run-id>/`, 32 KiB cap, mode `0600`, 7-day retention).
- `packages/model-usage/governor/structured-output-schema.ts` — Portable JSON Schema validation, strict-mode completeness checks, and structural `enum`/`const` matching.

## Internal Codex pilot lifecycle

[`pilot-launch-supervisor.ts`](./pilot-launch-supervisor.ts) is not registered with live routing. It needs a private artifact root, an exclusively delegated cgroup v2 root, a separately qualified sandbox command, and a bridge callback that durably revokes and drains the specific lease. The sandbox must prevent access to cgroup controls and enforce filesystem, egress, and credential isolation; cgroup membership alone does not provide those protections.

The pilot journals the cgroup's boot, device, and inode identity before spawning a credential-free helper. The helper joins the cgroup and waits for durable PID/start-time acknowledgement before executing the sandbox command. Recovery requires authorization for the exact scope and attempt. It revokes pending launch acknowledgement, fences the bridge, and verifies that the journaled cgroup is empty without signaling a bare PID. Missing or ambiguous evidence retains the active slot. Verified closure permits slot release, but does not refund unresolved spend.

## Shared pilot admission for API operations

[`inspectPilotImplementationParity`](./pilot-implementation-parity.ts) reads
all settled implementation operations in the exact registered two-arm scope;
callers cannot select a favorable subset. It returns operation-bound receipts
only after both arms have complete identity evidence and accounting. Non-
implementation receipts do not count. Matching observations do not attest QA,
candidate acceptance, or immutable model revisions.

For a registered pilot run, both `assessReservation` and `executeOperation` require trusted `pilotApi: { scopeId, registrationHash, routeId }` options. Register fresh run IDs with an absolute `deadlineAtMs` and a `policyHash` computed by `pilotEffectivePolicyHash` from the exact policy loading options. The request's run, profile, and attribution phase must match the registered API member. The effective policy, including overlays, must still match. The port advertises this behavior as `PILOT_API_VERSION`.

The pinned metered route must pass ordinary policy and ledger limits. Execution reserves one slot and estimated cost in the shared pilot ledger before reserving the ordinary API attempt. It never retries, fails over, or replays a pilot ID. A provider response with missing usage releases only the slot; timeout, cancellation, and ambiguous transport failure hold the slot and the estimate. A launched API attempt with unresolved closure cannot be recovered via the CLI cgroup recovery path.

When a reconciled API response has a provider-reported model, a provider request
ID, and complete usage within its reservation, settlement records an observed
model receipt on the exact shared pilot attempt. The raw request ID stays in
the ordinary ledger; the shared receipt contains a digest. Missing identity
does not change cost settlement or substitute the requested alias. Use
[`inspectPilotSmokeParity`](./pilot-smoke-parity.ts) to compare the two observed
IDs from an exact, settled smoke-only pair with one observed exchange per arm. A match is identity evidence, not
proof that the probes succeeded or authorization for another operation.

For an operation-bound smoke registration, the shared ledger admits only the
two registered operation IDs, input hashes, exact estimates, and deadline.
Codex cannot reserve until the API arm succeeds with a settled model receipt.
Incomplete usage or a rejected API response cannot authorize the second arm.
These are admission checks, not a live dispatch entry point.
The internal smoke measurement computes the effective policy digest, request
hash, and API estimate from committed policy bytes without overlays or a
ledger. An API request marked `smoke` without a registered binding is denied
rather than routed as an ordinary operation.
The smoke registration binds the raw SHA-256 in addition to the effective
policy digest. Assessment and dispatch parse and hash the same file read, so
even a formatting-only policy change invalidates the grant. Default smoke
adapter construction permits only the OpenAI API origin and rejects redirects.

The source checkout's `governor/pilot-live-smoke.ts` is the dedicated owner for
the engine's smoke-only command. It binds the system CA bundle and launcher
executables into the launch measurement, uses direct HTTPS without redirects
for the API, and uses the fixed no-bridge CONNECT sandbox for Codex. Codex usage
is estimated at the pinned API tariff, without cached-input discounts; missing
usage and overruns keep their existing conservative ledger treatment. This is
not a general live CLI route or a provider billing cap.

A successful, settled Codex segment returns an OpenAI author receipt bound to its scope, attempt, operation, input hash, and launch and fence evidence. The engine is responsible for binding that receipt to the candidate tree if it retains the edits; the model's completion text is not an authorship source.

The internal task owner records runtime credential mode only for a successful, settled implementation operation with an observed model. The fixed API transport checks the outgoing dedicated bearer credential; the fixed Codex launcher supplies its key in a private environment without persisted login state. The owner exposes only the credential path, mode and model observation binding. It does not expose keys or attest provider account identity or model revision.

## Core Invariants

1. **Exclusive Live Adapter Import Boundary:**
   - `packages/model-usage/governor/governor.ts` is the only production module outside `packages/model-usage/adapters/` permitted to import live provider adapters (`anthropic.ts`, `google.ts`, `openai-compatible.ts`, `xai.ts`).
   - Internal `governor-*.ts` modules, `circuit-breaker.ts`, `diagnostics.ts`, and `structured-output-schema.ts` never import `./governor.ts`.

2. **Two-Phase Reservation, Preflight & Idempotent Replay:**
   - Before every physical network attempt, the governor reserves worst-case tokens and cost in the run ledger.
   - `assessReservation` executes identical route selection, reservation sizing, and budget admission checks without calling a provider or persisting a new reservation.
   - Re-invoking `executeOperation` with the same `operationId` and identical normalized input hash returns the persisted `GovernorResult` (`replayed: true`) with zero network I/O; mismatched input throws `ERR_OPERATION_ID_REUSED`.

3. **Failure-Aware Failover & Malformed Structured Output:**
   - Timeouts, HTTP 5xx, quota/429 (including credit-balance 4xx), and malformed structured output prefer a healthy alternate vendor while reserving a bounded share of the operation deadline for remaining failover attempts.
   - When no alternate vendor is available, `implementer` and `repairer` roles permit one bounded same-route retry within a four-attempt operation ceiling and write a secret-redacted excerpt via `diagnostics.ts`.

4. **In-Flight Observability: Circuit State & Redacted Diagnostics (`circuit-breaker.ts`, `diagnostics.ts`):**
   - Active runs expose live `RESERVED` attempt records in `tools/.model-usage/runs/<run-id>.json` (including owner PID and reservation bounds; see [`../ledger/README.md`](../ledger/README.md)), cross-process provider cooldown windows and failure counters in `tools/.model-usage/provider-circuit.json`, and mode-`0600` secret-redacted malformed-output diagnostic excerpts in `tools/.model-usage/diagnostics/<run-id>/`.
