# Governed Codex task segments

Status: retired after governor implementation for `1.4.0-rc.1`. Codex stays disabled by default. Agent SDLC integration, reader qualification, and live budget calibration remain. Retirement does not authorize activation, spend, or hold release. See the [governor reference](../../../governor/README.md). Dependency: [exact API route pinning](exact-api-route-pinning.md). Parent: `agent-sdlc:docs/specs/ready/governed-implementation-routes.md`. Predecessor: [retired governed Codex segment pilot](governed-codex-segments.md).

## End state

Agent SDLC can pin implementation to an API route or opt-in Codex via the published governor package. The governor enforces the pin, reserves exposure, owns credentials and execution, and records failures for independent review and continual comparison. No paired-run protocol or benchmark mode.

The engine owns run approval, frozen-plan eligibility, repair decisions, workspace, read/write/check authorization, candidate lineage and acceptance, and Git delivery. A segment result proposes completion; it does not attest that checks passed, that the work is correct, or that a particular edit survived. Critic policy, unpinned API routing, subscription credentials, persistent CLI sessions, other CLI adapters, and automatic route recommendations are outside this release.

## Published consumer contract

Publish versioned, closed request, result, and evidence contracts from the package entry point. Names below are proposed. Ordinary consumers do not import pilot modules or rely on undocumented launch arguments.

| Surface | Required behavior |
|---|---|
| `registerImplementationRun` | Trusted host registers one immutable approval-backed binding per run before dispatch. Returns its durable ID and digest. |
| `executeOperation` with `implementationBindingRef` | Mark governed API implementation, including repairs. Require `exactRouteId` equal to the registered API route, and validate the run binding before ordinary API admission. |
| `assessImplementationRoute` | Read-only, no provider work. Report supported task shapes, verification/bridge and accounting modes, effective limits, contract and policy versions, and structured reasons for static ineligibility or current unavailability. Does not reserve capacity or promise admission. |
| `executeTaskSegment` with `implementationBindingRef` | Accept one authorized, bounded CLI implementation attempt. Return a schema-checked completion proposal or typed non-success. Never use the API-call adapter path as fallback. |
| `TaskSegmentBridgeLease` | Versioned lease descriptor, durable fence/drain acknowledgement, and authorized recovery channel; see below. |
| Operation inspection, cancellation and recovery | Inspect a sanitized record by bound run and operation identity without provider work. Support authorized, idempotent cancellation and recovery across restart without a live caller object. Inspection is not a replay or a release. |

### Durable run binding

- The engine's trusted host control plane registers the approved run. Registration is a privileged API capability configured by the operator at the governor/engine composition boundary, scoped to the consumer and state root. Neither a request field, a general model client, nor the CLI/bridge tooling can grant registration authority. Check the trusted approval reference against the host approval record. The registration records the approved scope; it does not create approval or confer launch authority.
- Under the governor ledger lock, store one record keyed by `runId` containing consumer and allowed implementation profile(s), approval/base/frozen-plan digests, exact route and transport, effective policy/runtime pins, approved data scope digest, credential mode, run deadline and implementation estimated-cost ceiling. An identical registration returns the existing reference. Conflicting records, including any changed ceiling or route, are rejected across restart and repair. Change of approved route or ceiling requires a new run and approval, never re-registration.
- Both entry points look up that record using `implementationBindingRef` (ID and digest). Bind each operation to task, attempt, candidate revision, phase, deadline, task input and completion schema, and to the bridge lease for CLI. Validate consumer/profile, approval scope and route on each request. Request limits may tighten an operation but cannot change the run record or reset spend. Mark implementation with trusted phase/profile authority, not caller attribution: on a registered run reject implementation dispatch missing the reference, including attempts to relabel it as critic work. Critic operations remain available through their separately authorized profile and do not inherit the pin or charge the implementation ceiling. Unregistered API consumers retain standalone pinning and existing budgets.

### Capability assessment

- The engine validates spec/base/package/path authorization and evaluates the entire frozen DAG against the returned capabilities. First release advertises bounded regular text create and replace at exact paths and configured check IDs, including in-scope parent directories for declared creation. The bridge enforces existence semantics and containment against the actual candidate revision. No general shell, arbitrary generator, delete, rename, links, or writable checkout. The governor qualifies the isolation and bridge lifecycle, not file-level permission logic.
- Assess contract, route, policy, credential and installation compatibility without exposing secrets or performing paid liveness checks. Validate again immediately before dispatch; no previous assessment can authorize a drifted runtime or bypass current admission. A trusted policy allowlists the consumer, route, credential slot and permitted vendor endpoint. Lower-only local overrides can restrict or disable, not enroll callers, change accounting mode, or swap model, binary, or endpoint.

### Denial and replay

Invalid, untrusted, or conflicting bindings fail before claiming an operation ID. Log a separate sanitized rejection reference, not a row that can overwrite or poison an approved operation. A valid binding that is temporarily blocked before admission (busy slot, cooldown, or temporarily unavailable capacity) records a `not-admitted` event with a reason and retry time when known. The same operation ID and identical input may be reassessed while authorization is valid; retain denial events without counting them as paid attempts. Permanent capability/policy mismatch or expired authorization on a valid binding yields a terminal denial and inspection reference. Once admitted, the same binding can only inspect/recover the recorded disposition, never launch again. An engine-authorized new attempt needs a new operation ID.

## Policy and budget schema

Version the closed policy. Keep existing API policies and required API limits valid without modification (`kind: api-call` by default for legacy routes). Add explicit `kind: cli-segment` and `accountingMode: estimated-segment-cost` to the supported Codex route, and a distinct CLI consumer/profile allowlist. Opt-in base policy must explicitly select segmented accounting; the default does not enable CLI. A host that needs hard token or physical-call caps across both transports cannot enable it.

The CLI profile declares finite maximum duration, bridge calls, and reservation per segment, plus run limits for segment count, duration and estimated cost. The instance policy declares finite CLI segment count and live/fenced concurrency limits, independent of API call and reservation counters. The first release also limits each run to one live or fenced CLI segment. Segment count admission includes pending reservations and charges a possible execution once; release a claim only with proven non-execution. Instance counters apply across runs under one state root.

In segmented mode, `runMaxTotalTokens`, `runMaxPhysicalCalls`, `instance.maxTotalTokens`, `instance.maxPhysicalCalls` and API concurrency remain enforceable API-only limits. Report observed CLI tokens or physical calls separately when known; an unobserved count is not zero. Both transports count toward the instance estimated-cost limit and, for registered implementation work, the immutable run implementation ceiling. Intake accounts for settled charges, reservations and unresolved holds once at each applicable limit. Do not mix segment reservations with premium API request units or use segment count as a surrogate for physical calls.

## Codex execution lifecycle

### Admission and launch

- Ship the CLI route disabled by default. Qualify an explicit Linux runtime: pinned Codex build and companion components, verified isolation and process supervision, ephemeral noninteractive structured execution, dedicated metered API credentials, and verifiable provider identity and usage. Publish installation, identity checks and disablement instructions. No fallback to a stock binary, login session, ambient config, subscription, or unqualified runtime.
- Admit before spawn under all applicable policy, run, phase and operation limits. Reserve an integer estimated micro-USD amount derived from qualified accounting and limits, not a requester assertion or a single API-call estimate. Include settled estimates, open reservations, and unresolved holds in remaining exposure, including pinned API implementation and repairs as applicable. Charge applicable limits from the same durable record, not from parallel balances that can disagree. Reject any policy requiring a hard billing, token, or physical-call limit the route cannot enforce; keep ordinary API protections intact.
- Atomically claim the durable operation, commit its reservation, and acquire the single live CLI segment slot for the run, across workers, tasks, and repairs. Use the existing governor state root and locking discipline; no independent mutable budget. Journal launch intent and verifiable process-container identity before the child can perform provider work. Run subprocess and bridge interactions outside the synchronous ledger lock. An identical request returns the recorded outcome or in-progress/held disposition; a mismatch fails closed. Ambiguous launch is potentially executed and never replayed.
- The governor alone spawns and supervises the CLI. Keep the process tree in verified containment and restrict egress to the approved vendor endpoint and the pinned, revocable engine bridge. Keep provider credentials out of the bridge and its tool payloads; do not let task inputs select executables, flags, endpoints, secrets, or shell commands. Use bounded runtime/output and bridge limits. The engine validates the tool actions independently of process isolation.

### Stop and recover

- Enforce the earliest deadline. Cancel on request, limit, or supervision loss; attempt process cleanup even if bridge acknowledgement fails. Require both a verified process exit and the durable bridge acknowledgement below. A clean exit alone is neither quiescence nor valid completion. No automatic CLI retry, session resume, substitution, or bridge reopening.
- CLI records are not subject to API stale-reservation or stale-operation recovery. Owner death and deadline expiry may mark them recovery-required, never release their run or instance segment slot. Live and fenced segments count against CLI concurrency only. Unrelated API traffic, including critics, remains eligible under its own concurrency, circuit and shared cost limits. A fresh process uses recorded container identity, never a bare PID, even before a child PID is journaled.
- Verified closure can release the active slot while a financial hold remains. CLI exit cannot close an ambiguous API attempt. Keep authorized inspection and recovery available with launch disabled.

### Durable bridge contract

The engine creates a private lease outside the candidate worktree. The versioned descriptor binds `leaseId`, run/task/operation/attempt, initial candidate revision, scoped bridge endpoint identity and an opaque recovery locator. The launch token is separate and never persisted in the descriptor. Journal the descriptor before launch. The governor invokes idempotent `revokeAndDrain` through a trusted host-configured recovery provider; an authorized fresh host process resolves the locator through the engine's durable lease store. No arbitrary path or callback supplied by an operation or vendor process. Recovery does not require the original bridge server or token and cannot create or reopen a lease.

Require a trusted, durable acknowledgement bound to the exact lease and attempt, with final candidate revision/disposition, monotonic fence marker, and evidence that accepted writers completed or were stopped. Revocation bars new actions first; an unresolved pending write is not a drain acknowledgement. The engine can reconstruct the lease after restart and either prove the last revision or durably invalidate an uncertain candidate after proving all writers stopped. Missing, mismatched, or unverifiable evidence leaves the slot fenced. Verify the persisted acknowledgement, not an arbitrary supplied digest. Adapt the engine's `persistence/pilot-fixture-lease.ts` durable fence; a pending-edit indication alone does not meet the new contract.

## Accounting and observations

Use the governor ledger as the source of truth. Persist dispatch intent before paid work and return or link to a versioned sanitized observation on denial, interruption, failure and success. A preflight assessment alone is not an execution attempt. Old records remain readable without inventing fields.

| Evidence | Required distinction |
|---|---|
| Route and identity | Requested route and configured model versus dispatched route, observed canonical vendor and observed model/revision. Keep verified observations on failures and bind them to operation and candidate-input revision. The engine maps them to retained edits. |
| Lifecycle | Run/task/attempt/operation identity, transport, reservation/admission, measured start and elapsed time where available, terminal outcome/reason, bridge fencing and quiescence, usage disposition, retry/physical-attempt references where observed. Do not equate one CLI segment with one provider call. |
| Money and usage | Keep estimated exposure, reserved amount, unresolved hold, settled estimate, and independently confirmed billing distinct. Retain usage source and completeness (`complete`, `partial`, `missing`); absent data is not zero. Validate and deduplicate qualified CLI events; do not double count aggregate token subdivisions or price a segment as one API prompt. |

**Interrupted identity is new work.** Persist canonical vendor evidence during execution when trusted transport observation proves an authenticated provider exchange on the isolated, bound route. A launched binary, configured destination or TLS connection alone is insufficient. Verify and persist each observed model from trustworthy provider metadata separately; complete verified observations can survive a truncated later exchange, with model coverage marked partial and revision unknown unless observed. Never promote a partial observation to a whole-segment model claim. Do not require valid completion or complete usage for verified vendor evidence; if provenance is missing or conflicting, report unknown and let the engine fail closed for retained edits.

Complete usage plus proven closure replaces the reservation with the full estimate. Record an overrun without clamping and latch a stop on further implementation of that registered run; no in-run reset, even after reconciliation. Its full charge also counts against profile/instance limits, without a separate profile-wide or instance-wide latch. Partial or missing usage retains at least the reservation or greater attributable observed exposure. Only proven no execution can release the reservation as unspent. Settlement and recovery do not double-charge, clear unrelated holds or reopen a slot. No timeout, discard, disablement or operator assertion releases an unresolved hold.

Do not store raw prompts, tool payloads, transcripts, credentials, or unrestricted process output in shared observations. Bound and redact diagnostics. Do not require raw provider request IDs in the consumer-facing record; preserve any necessary recovery reference in the governor's restricted state.

## Acceptance criteria

| ID | Offline-observable result |
|---|---|
| GOV-01 | Explicit segmented policy admits a qualified fixture; a global hard-call/token policy or widened local override cannot. |
| GOV-02 | Assessment never reserves or launches and reports create, replace and check capabilities. Runtime drift prevents subsequent launch. |
| GOV-03 | API and CLI implementation require the durable run binding. After restart, changes to route or ceiling and missing references are rejected; authorized critics stay independent. |
| GOV-04 | Concurrent workers cannot spawn twice; reserve and journal first. Identical admitted replay only inspects the existing operation. |
| GOV-05 | Temporary denial can be reassessed; an invalid binding leaves the valid operation ID untouched. |
| GOV-06 | Timeout or owner death never clears the CLI fence through API stale recovery; otherwise eligible API traffic proceeds while CLI is fenced. |
| GOV-07 | A fresh process recovers a pre-PID launch without signaling a reused PID or relaunching it. |
| GOV-08 | Fresh bridge recovery can prove a drained revision without the original caller; an unproved pending write cannot free the slot. |
| GOV-09 | Verified closure releases concurrency but not missing/partial usage holds. |
| GOV-10 | Complete usage replaces its reservation once; duplicate evidence does not double-charge. |
| GOV-11 | Overrun persists the full charge and blocks further implementation on that run. |
| GOV-12 | Proven non-execution releases the unspent reservation, unlike an ambiguous launch. |
| GOV-13 | Interrupted operation retains verified vendor evidence independent of usage; missing or conflicting evidence stays unknown, and incomplete model observations stay partial. |
| GOV-14 | Fixture launch keeps provider credentials out of the bridge; invalid or oversized output cannot become a completion proposal or leak raw payloads in shared observations. |
| GOV-15 | Readers qualify before new writes; disabling dispatch preserves recovery and all historical evidence. Legacy pilot grants cannot authorize a launch. |

## Release and pilot disposition

1. Qualify with fake processes and fixture bridge. Implementation done bar: `pnpm run build && pnpm run typecheck && pnpm run test:unit && pnpm run audit:pricing`. Document exports, installation, policy, credentials and recovery. The production package adds no `PILOT_API_VERSION`, `PilotApiBinding`, or `pilotEffectivePolicyHash` export; existing pilot artifacts keep their own compatibility.
2. **Reader-first cutover.** Keep new-format writes disabled until every governor reader/writer of the shared state root is upgraded, including ordinary API workers, and engine ledger, model-operation, status, trace/archive and export readers pass old/new fixtures. Stop or isolate old workers before enabling writes; a 1.2.1 process must never open the shared root once it holds new envelopes. Do not start a parallel writable root to reset exposure. Rollback is disablement on a compatible binary, not downgrade; retain recovery and holds.
3. Retain historical records and recovery. Retire pilot dispatch only after proving legacy grants cannot authorize ordinary runs. Publish for engine qualification; a bounded live run requires separate approval.

### Pilot reuse

Reference commit `ee9663cbd423f771caa48f63967bd00eed4d0ecc` (local ref `archive/governed-pilot-queue`); do not depend on or merge the branch.

- Adapt the transport and fake-process fixtures in `adapters/codex-segment*`, containment and relay in `adapters/pilot-task-{sandbox,bridge-relay}*`, and process supervision in `governor/pilot-launch-supervisor*`.
- Adapt `governor/pilot-codex-pricing*` and `ledger/ledger-pilot*` accounting, recovery and offline regressions, not pair admission.
- Build ordinary run registration, restart-safe bridge recovery, and interrupted identity evidence as new contracts. The pilot observer is a reference, not proof of interrupted authorship.
