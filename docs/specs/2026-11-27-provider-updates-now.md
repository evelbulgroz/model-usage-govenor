# Provider updates to implement now

Reference for two committed policy changes. Evidence was read from the provider price and model pages on 27 November 2026.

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

## 2. Replace the Gemini 3.6 Flash introductory rate on 1 January 2027

The doubled integers must not be the committed rates while Google still bills the introductory rate. Merge this on 1 January 2027.

### Current behavior

`google-gemini-conservative` pins `gemini-3.6-flash` at $0.75 input, $3.75 output, and $0.075 implicit cache read per 1M tokens (`750000`, `3750000`, `75000` micro-USD). `thinkingConfig.thinkingLevel` is `minimal`. The Google pricing page states those paid standard rates through 31 December 2026, then $1.50, $7.50, and $0.15 from 1 January 2027. The same step applies to `gemini-3.8-flash`, which this route does not pin.

`scripts/audit-pricing.ts --bump` rewrites input, output, `effectiveDate`, and `citationUrl`. It preserves `cacheReadMicrousdPerMillionTokens` and does not edit the narrative paragraphs.

### Required behavior

On the merge date, set `google-gemini-conservative` to:

| Field | Value |
|---|---|
| `inputMicrousdPerMillionTokens` | `1500000` |
| `outputMicrousdPerMillionTokens` | `7500000` |
| `cacheReadMicrousdPerMillionTokens` | `150000` |
| `effectiveDate` | `2027-01-01` |
| `citationUrl` | `https://aistudio.google.com/docs/pricing` |

Keep the model id, `thinkingLevel` `minimal`, ceilings, and the absence of a cache-write rate. The governor does not send explicit Gemini cache creation, so the hourly cache-storage price stays out of the card.

`pricingVersion` becomes `2027-01-01`. Update the classification paragraph that still calls the $0.75 / $3.75 / $0.075 figures an introductory rate, and the sentence that prices `cachedContentTokenCount` at $0.075.

`scripts/audit-pricing.ts` compares only input, output, `effectiveDate`, and `citationUrl`. `parseMarkdownPricingTable` reads a five-cell row, and the handbook table has no cache-read column. `pnpm run audit:pricing` therefore cannot prove the cache-read change. This change extends the auditor in the same commit as the rate.

Add a `Cache read (µUSD/1M)` column between Output and Effective date on every row of the metered rate table. A `-` cell means the policy omits `cacheReadMicrousdPerMillionTokens`. An integer cell is that rate. Copy each route's current cache-read value into the new cell. Only `google-gemini-conservative` changes, from `75000` to `150000`. `openai-compatible-conservative` stays `-`.

`PricingTableRow` gains `cacheReadRate: number | null`. The row pattern requires the new cell, so a five-cell row does not match. `auditPricing` reports a mismatch when the handbook cell is `-` and the policy field is present, when the cell is an integer and the field is absent, or when the two integers differ. `bumpPricing` still has no cache-read argument. Its rewritten row keeps the route's existing cache-read value, or `-` when the field is absent. Set the Gemini policy field before the bump so the emitted cell is `150000`.

`scripts/audit-pricing.spec.mjs` fixtures gain the column. Add a case where policy cache read `150000` fails against handbook `-`, and a case where both sides are `150000` and the audit passes.

The classification paragraph and the `cachedContentTokenCount` sentence change from $0.075 to $0.15 in the same commit. `policy/policy-validation.spec.mjs` expects `150000`.

### Files

- `policy/default-policy.json`
- `policy/policy-validation.spec.mjs`
- `PROVIDER-CAPABILITIES.md`
- `scripts/audit-pricing.ts`
- `scripts/audit-pricing.spec.mjs`

### Acceptance

- `auditPricing` fails when `google-gemini-conservative` has policy cache read `150000` and the handbook cell is not `150000`.
- The merged handbook cell for that route is `150000`, and input, output, date, and citation still match.
- A route with no cache-read field still audits against `-`.
- The same local done bar as section 1.
- The committed card still contains the introductory rates, and the five-column table, on any commit dated before 1 January 2027.

## Out of scope

New model ids, Gemini 4 routes, long-context rate tiers, service tiers, and longer cache TTLs are specified in `docs/specs/2026-11-27-provider-updates-later.md`. Route order stays with `docs/backlog.md`.
