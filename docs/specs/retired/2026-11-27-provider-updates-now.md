# Provider updates to implement now

Retired. The `gpt-6.2-sol` pin and the cache-read audit are in the tree. Evidence was read from the provider price and model pages on 27 November 2026.

The Gemini 3.6 Flash rate that takes effect on 1 January 2027 is specified in `docs/specs/ready/2027-01-01-gemini-3.6-flash-rate.md`. Model and long-context work that waits on an adapter or pricing contract is specified in `docs/specs/2026-11-27-provider-updates-later.md`.

`pricingVersion` is the maximum `pricing.effectiveDate` across routes. `schemaVersion` stays `1.0.0`. A change to `policy/default-policy.json` changes the policy hash that consumers pin. Publish and re-qualify those consumers after each change lands.

## 1. Pin OpenAI quality to `gpt-6.2-sol`

Ship this as soon as the tests below pass.

### Current behavior

`openai-compatible-quality` pins `gpt-6.1-sol` with `reasoning.effort` `low`. Short-context rates are $2.00 input, $0.10 cache read, $2.50 for a 30-minute cache write, and $10.00 output per 1M tokens. The write rate is stored in `cacheWrite5mMicrousdPerMillionTokens`. Ceilings in `policy/default-policy.json` are 922,000 prompt tokens, 48,000 completion tokens, and 970,000 tokens per attempt.

Explicit prompt caching is enabled only when `route.model === 'gpt-6.1-sol'` in `adapters/openai-compatible.ts`. `OPENAI_REASONING_MODELS` in `policy/policy-route-catalog.ts` contains only that id. A policy pin that skips those two edits drops cache breakpoints and fails validation.

### Required behavior

Pin `openai-compatible-quality` to `gpt-6.2-sol`. Keep the route id, Chat Completions URL, strict JSON Schema `response_format`, `reasoning.effort` `low`, and the ceilings above.

Keep the numeric rates. Set this route's `effectiveDate` to `2026-11-27` and point `citationUrl` at `https://developers.openai.com/api/docs/pricing`. `pricingVersion` becomes `2026-11-27` unless a later route date is already present. Other routes keep their own evidence dates.

Replace `gpt-6.1-sol` with `gpt-6.2-sol` in both allowlists. Leave the cache predicate tied to that one model id. `gpt-6.2-sol` still accepts `low`, `medium`, and `high`. Do not add `xhigh` or `max` to `OPENAI_REASONING_EFFORTS`.

The model card still caps input at 922,000 tokens and lists a 1,050,000-token context window and 128,000-token max output. Do not raise the governor ceilings. Prompts above 272,000 tokens remain on the short-context card already documented in `PROVIDER-CAPABILITIES.md`.

`PROVIDER-CAPABILITIES.md` currently describes a 16,000 completion-token ceiling and a 938,000-token attempt ceiling for this route. The paragraph rewritten for this pin must quote the ceilings in `policy/default-policy.json`.

### Files

- `policy/default-policy.json`
- `policy/policy-route-catalog.ts`
- `policy/policy-validation.spec.mjs`
- `adapters/openai-compatible.ts`
- `adapters/live-adapters-openai-xai.spec.mjs`
- `adapters/reasoning-xai.spec.mjs`
- `adapters/README.md`
- `PROVIDER-CAPABILITIES.md`

Synthetic ledger fixtures that use `2026-10-16` as an arbitrary version string stay as they are.

### Acceptance

- `pnpm run build && pnpm run typecheck && pnpm run test:unit && pnpm run audit:pricing`
- The quality OpenAI request body still sends `prompt_cache_options.mode=explicit`, `ttl` `30m`, `reasoning_effort` `low`, and strict `json_schema` when the prompt has blocks.
- `gpt-4o-mini` still sends none of those cache or reasoning fields.

## 2. Add cache-read parity to the pricing audit

Ship this with section 1, or in a following commit. It copies the rates already committed. It does not change them.

### Current behavior

`scripts/audit-pricing.ts` compares input, output, `effectiveDate`, and `citationUrl`. `parseMarkdownPricingTable` reads a five-cell row, and the metered rate table in `PROVIDER-CAPABILITIES.md` has no cache-read column. A change to `cacheReadMicrousdPerMillionTokens` can pass `pnpm run audit:pricing`.

`bumpPricing` rewrites input, output, `effectiveDate`, and `citationUrl`. It preserves `cacheReadMicrousdPerMillionTokens` on the policy object and does not edit narrative paragraphs.

### Required behavior

Add a `Cache read (µUSD/1M)` column between Output and Effective date on every row of the metered rate table. A `-` cell means the policy omits `cacheReadMicrousdPerMillionTokens`. An integer cell is that rate. Copy each route's current value. `google-gemini-conservative` stays `75000`. `openai-compatible-conservative` stays `-`.

`PricingTableRow` gains `cacheReadRate: number | null`. The row pattern requires the new cell, so a five-cell row does not match. `auditPricing` reports a mismatch when the handbook cell is `-` and the policy field is present, when the cell is an integer and the field is absent, or when the two integers differ.

`bumpPricing` still has no cache-read argument. Its rewritten row keeps the route's existing cache-read value, or `-` when the field is absent.

`scripts/audit-pricing.spec.mjs` fixtures gain the column. One case fails when the policy cache read is an integer and the handbook cell is `-`. One case passes when both sides are that same integer.

### Files

- `PROVIDER-CAPABILITIES.md`
- `scripts/audit-pricing.ts`
- `scripts/audit-pricing.spec.mjs`

### Acceptance

- `auditPricing` fails when a route's policy cache read and handbook cell disagree, and passes when every cell matches the committed policy, including `google-gemini-conservative` at `75000`.
- A route with no cache-read field audits against `-`.
- `pnpm run build && pnpm run typecheck && pnpm run test:unit && pnpm run audit:pricing`
- The committed Gemini 3.6 Flash input, output, and cache-read rates are still `750000`, `3750000`, and `75000`.

## Out of scope

The 1 January 2027 Flash rate is specified in `docs/specs/ready/2027-01-01-gemini-3.6-flash-rate.md`. New model ids, Gemini 4 routes, long-context rate tiers, service tiers, and longer cache TTLs are specified in `docs/specs/2026-11-27-provider-updates-later.md`. Route order stays with `docs/backlog.md`.
