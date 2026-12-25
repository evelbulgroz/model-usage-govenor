# Governor Execution & Failover (`packages/model-usage/governor/`)

Orchestrates governed model operations from pre-dispatch budget reservation through physical provider dispatch, failure-aware failover, structured-output validation, and durable attempt reconciliation.

## Exact API pins and task segments

Set `routingConstraints.exactRouteId` on `executeOperation` to prohibit
cross-route failover. A cooling pin denies before a new reservation and reports
`metadata.retryAt`; permitted same-route retries still reserve individually.

The package root exports `createImplementationGovernor`. Compose it in the
trusted host with approval checks for run registration, task dispatch, and
inspection/recovery. The registered API path additionally uses the ordinary
`executeOperation` with `implementationBindingRef`, `implementationAttempt`,
an exact route, and the host's `authorizeImplementationApi` callback. This
callback must distinguish authorized implementation operations from authorized
critic work. A reference or caller-supplied profile is not authority.

For a read-only check before the host claims an implementation attempt, provide
`authorizeImplementationApiAssessment` to `assessReservation`. It checks the
exact normalized request but grants no execution authority and writes no
reservation. When supplied, its denial does not fall back to execution authority.
When omitted, assessment still uses `authorizeImplementationApi` for backward
compatibility. `executeOperation` always requires its own execution authority;
assessment is neither a reservation nor a guarantee of later admission.

`assessImplementationRoute` is read-only and returns the binding's `runtimeDigest`
for either transport. When given `runId`, it also reports `existingRunDeadlineAtMs`.
`registerImplementationRun` can attach to the same `1.2.0` run after pre-freeze
API review. The binding deadline must not extend the existing deadline. All
prior operations must use declared non-implementation profiles and match the
host's durable phase evidence through `authorizePriorOperations`; caller
attribution alone is not evidence. The governor compares the exact approved
history under the ledger lock and refuses active reservations or changed
history. Successful attachment preserves prior charges, holds, and deadlines.

`executeTaskSegment` returns an observation, optionally
with a schema-valid completion proposal. `inspectImplementationOperation`,
`cancelImplementationOperation`, and `recoverImplementationOperation` take
the bound run reference and operation ID. A fresh worker uses the same durable
host bridge provider to resolve the lease and acknowledge revoke/drain; it
must not depend on the old listener or open a replacement write lease.

Use the public `taskSegmentEndpointDigest` and `taskSegmentLeaseDigest` for
`endpointIdentity` and the drain receipt's `leaseDigest`. Both use SHA-256 over
UTF-8 canonical JSON, with object keys sorted and no added whitespace. The URL
is a JSON string and is hashed exactly as passed, without URL normalization.
Authorized segment readback returns `closure: null` until both proofs have
been recorded, then the bound bridge acknowledgement and process digest.
Readback never returns the completion proposal.

Codex is disabled in the bundled policy. Use only a qualified **patched
Codex 0.178.0** binary and companion, the approved CA, Bubblewrap, a private
canonical short artifact root, and a delegated cgroup v2 root. The trusted
configuration names a dedicated `CODEX_*` environment slot, not the secret.
`inspectCodexInstallation` measures the digest and probes isolation without
calling a provider. Bind that digest to base policy and run authorization; an
ordinary stock binary is not a substitute. The tool bridge gets its own
revocable token and enforces the declared edit/check and call limits. The
runtime exposes neither a writable checkout nor unrestricted egress.

Set `ledgerWrites: 'readers-upgraded'` only after all consumers of the state
root support `1.3.0`. Disabling the route is the rollback; do not reopen
the shared root with an older governor or reset holds in a fresh root.
Segment counts are not physical-call counts. Reservations and usage-derived
charges are estimates, not provider billing caps.

The supervisor checkpoints sanitized provider identity while the segment
runs. A restart can retain that evidence with partial model coverage, but
cannot infer missing usage from identity or closure. A recovered segment
without complete, bound usage keeps its financial hold.

## Key Files & Entrypoints

- `packages/model-usage/governor/governor.ts` — Public facade exporting `executeOperation`, `assessReservation`, `validateSchemaDefinition`, and `assertStrictModeSchemaCompleteness` (re-exported by the package root barrel `packages/model-usage/governor.ts`).
- `packages/model-usage/governor/governor-reservation.ts` — Route candidate resolution, worst-case reservation sizing (`reservationChargeForRoute`), durable replay lookup, and dry-run `assessReservation`.
- `packages/model-usage/governor/governor-attempt.ts` — Physical attempt dispatch (`dispatchAttempt`), linked abort/timeout signals, failure outcome classification (`classifyAttemptOutcome`), and failover deadline budgeting (`reservedFailoverTimeMs`).
- `packages/model-usage/governor/governor-result.ts` — `GovernorResult` assembly and counterfactual Tier-2 cost calculation (`calculateCounterfactualTier2Cost`).
- `packages/model-usage/governor/circuit-breaker.ts` — Cross-process `ProviderCircuitBreaker` (`tools/.model-usage/provider-circuit.json`) enforcing cooldowns and retry schedules after provider failures.
- `packages/model-usage/governor/diagnostics.ts` — Redacted malformed-output diagnostic capture (`tools/.model-usage/diagnostics/<run-id>/`, 32 KiB cap, mode `0600`, 7-day retention).
- `packages/model-usage/governor/structured-output-schema.ts` — Portable JSON Schema validation, strict-mode completeness checks, and structural `enum`/`const` matching.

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
