# Exact API route pinning

Status: retired after implementation for `1.4.0-rc.1`. Exact API pinning is independent of [governed Codex task segments](governed-implementation-routes.md). See the [routing reference](../../../routing/README.md) for current behavior.

## Contract

Add optional `routingConstraints.exactRouteId` to the closed `executeOperation` request contract. A pin limits this operation to one existing API route ID. `preferredRouteIds` remains a preference for unpinned operations; it cannot change the pinned route. The feature does not create run-wide approval or a budget grant; the governed implementation contract adds those separately.

- Validate the pin and include it in the durable normalized input identity. Changing, adding, or removing a pin on an already recorded operation is a conflicting replay. Omitting it preserves the prior normalized hash, existing ledger readability, result semantics, routing order, and retry/failover behavior.
- Apply the pin before ranking and budget-pressure selection. Enforce all existing profile, consumer, capability, vendor, credential, metering, and budget constraints. Unknown, disallowed, unsupported, or unaffordable pins return a typed reason and the safe requested route ID. A CLI route is not a valid API pin. No route alias, cheaper route, alternate vendor, or different route for the same provider may substitute.
- An open circuit for the pinned provider returns `circuit-cooldown` before reservation or dispatch, with a governor-sourced UTC `retryAt` for the current cooldown. Recheck before each same-route physical attempt; do not assume cooldown expiry guarantees eligibility. Preserve unpinned cooldown behavior.
- Pinned operations can still use existing policy-permitted same-route retries. Each has its own durable physical-attempt reservation and shares the original deadline. Failure, malformed output, or retry exhaustion never opens cross-route failover. This is operation-level transport retry, not permission to start a new source-edit attempt.
- No new ledger envelope version is required for this slice. Ordinary readers continue to read existing records; changing the pin cannot resume or reinterpret a legacy attempt. Portable audit metadata and implementation-run denial records are specified in the follow-on contract, not prerequisites for this release.

## Pilot reference

At `ee9663cbd423f771caa48f63967bd00eed4d0ecc` (local ref `archive/governed-pilot-queue`), use `governor/pilot-api.ts` as a reference for denying cooldown before dispatch, and `governor/pilot-api.spec.mjs` for single-route fixture setup. Extend the ordinary `governor/governor-retry-failover.spec.mjs` suite for pinned failures and retry timing. Implement the pin in the ordinary router and executor; do not port the pilot API wrapper, pair admission, or pilot retry policy. The archive is a reference, not a dependency.

## Acceptance criteria

| ID | Offline-observable result |
|---|---|
| PIN-01 | A permitted pin dispatches to exactly that route despite contrary preferences and budget-pressure ordering. |
| PIN-02 | Unknown, disabled, capability- or vendor-filtered, wrong-transport, and unaffordable pins fail with no fallback or paid attempt. |
| PIN-03 | A cooling provider causes no pinned dispatch or new reservation and reports `retryAt`, including when the circuit opens before a same-route retry. |
| PIN-04 | Policy-permitted same-route retries reserve separately; exhausted retries and malformed output never dispatch on another route, even another route for the same provider. |
| PIN-05 | Recorded operations reject pin drift; unchanged unpinned requests replay existing records and preserve routing, cooldown, and failover behavior. |

Use the existing governor and routing test suites with fake adapters and clock. Update the public request and routing references alongside implementation. Implementation done bar: `pnpm run build && pnpm run typecheck && pnpm run test:unit && pnpm run audit:pricing`.
