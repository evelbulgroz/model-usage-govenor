# Provider updates to implement later

Reference for model and billing work that needs an adapter or pricing change before a route can be enabled. Prices below were read from the provider pages on 27 November 2026. Re-read the cited page before enabling a route. Enabling still requires the six evidence checks in `PROVIDER-CAPABILITIES.md`.

The immediate pin and cache-read audit are specified in `docs/specs/2026-11-27-provider-updates-now.md`. The 1 January 2027 Flash rate is specified in `docs/specs/2027-01-01-gemini-3.6-flash-rate.md`.

## Hold until the adapter can enforce the contract

### `gemini-4-hydrogen` for `google-gemini-quality`

`gemini-3.1-pro-preview` remains a preview at $2.00 / $12.00 up to 200,000 prompt tokens, and $4.00 / $18.00 above that, with implicit cache reads at $0.20 / $0.40. `gemini-4-hydrogen` is GA as of 12 November 2026 at a flat $1.50 input, $7.50 output, and $0.075 implicit cache read, with no 200,000-token price cliff. Citation: `https://aistudio.google.com/docs/pricing`.

`thinkingLevel` `medium` is allowed by `GOOGLE_REASONING_EFFORTS` and is a legal Hydrogen level. `minimal` is rejected on Gemini 4. `xhigh` is not in the policy allowlist.

A non-streaming `generateContent` hop caps output at 32,768 tokens and resumes with `continuationToken`. `google-gemini-quality` allows 48,000 completion tokens, and `adapters/google.ts` sends that value as `maxOutputTokens` with no continuation loop. Thinking tokens count against that cap.

Implement continuation that resubmits the original request with the returned `continuationToken`, or lower this route's completion ceiling to 32,768, before changing the model id. Keep one short-context rate only if the replacement truly has a flat card. Hydrogen does.

### `gemini-3.8-flash` for `google-gemini-conservative`

Google describes `gemini-3.6-flash` as the previous Flash generation and `gemini-3.8-flash` as the current one. Through 31 December 2026 their paid rates match. Both double on 1 January 2027.

`gemini-3.7-flash` now routes to `gemini-3.8-flash` and its model page says `minimal` returns an error. The conservative route sends `thinkingLevel` `minimal`. Move the pin only after a contract test shows `gemini-3.8-flash` accepts `minimal`. If it does not, keep `gemini-3.6-flash` at the rate in `docs/specs/2027-01-01-gemini-3.6-flash-rate.md`.

### `claude-haiku-5-5` as a new conservative route

Haiku 5.5 is $0.10 input, $0.50 output, $0.01 cache read, and $0.125 for a 5-minute cache write per 1M tokens when the prompt is at most 100,000 tokens. Above 100,000 tokens the whole request is $0.50 / $2.50, with cache read $0.05 and 5-minute write $0.625. Context and max output are 1M and 128k. Structured outputs list this model. Citation: `https://platform.claude.com/docs/en/about-claude/pricing`.

`adapters/anthropic.ts` sends `thinking: { type: "between_tools" }` on every Messages request. Sonnet 5.5 documents that setting. Enable a Haiku route only after the Models API, or a fixture taken from it, shows Haiku accepts `between_tools`.

Give the route the existing conservative ceilings (12,000 prompt tokens and 4,000 completion tokens) so the request stays inside the cheap tier. Store the up-to-100,000-token rates. Do not copy the Sonnet quality ceilings onto this price.

Haiku stays outside `ANTHROPIC_REASONING_MODELS` from the Fable section. The route omits `reasoning`, and the adapter keeps sending `between_tools` for every anthropic model outside that set. A `reasoning` object on Haiku remains a validation error.

### `claude-fable-5-2` as an optional higher tier

Fable 5.2, released 9 November 2026, is $8 input, $40 output, $0.20 cache read, and $10 for a 5-minute cache write per 1M tokens. Max output is 128k. Adaptive thinking is always on. `between_tools` and `thinking` disabled both return HTTP 400. Forced `tool_choice` of `any` or `tool` also returns HTTP 400. Citation: `https://platform.claude.com/docs/en/models/fable-5-2/overview`.

Reuse the existing `reasoning` object. Do not add a route key. `ROUTE_KEYS` already contains `reasoning`, and `REASONING_KEYS` stays `{effort}`.

`validateRouteReasoning` in `policy/policy-route-catalog.ts` returns when both the capability and the object are absent, then rejects every anthropic object at the terminal provider check. Change that function as follows:

- `ANTHROPIC_REASONING_MODELS` is `claude-fable-5-2` only. `ANTHROPIC_REASONING_EFFORTS` is `low`, `medium`, and `high`. Those three values already have ranks in `EFFORT_RANK`, so a local policy can lower the committed effort. Do not accept `xhigh` or `max`.
- A route whose model is in that set must carry capability `reasoning` and a `reasoning` object. Absence is a validation error, including the case the function currently returns early.
- Any other anthropic model with a `reasoning` object fails validation. Sonnet and Haiku omit the object.

`adapters/anthropic.ts` branches on that model set. For `claude-fable-5-2`, omit `thinking` and set `output_config.effort` to `route.reasoning.effort` beside the existing `output_config.format`. Omitting `thinking` leaves adaptive thinking on, which this model cannot disable. For every other anthropic model, keep `thinking: { type: "between_tools" }` and omit `output_config.effort`. Sonnet 5.5 accepts `between_tools` at `low`, `medium`, and `high`, and the API default is `high`, so the current Sonnet body stays valid.

Pin the new route at effort `high`, the documented start. Citation: `https://platform.claude.com/docs/en/build-with-claude/effort`. Fable is four times the Sonnet token price, so it is a new route, not a replacement for `anthropic-claude-quality`.

### `grok-4.3` for `xai-grok-conservative`

`grok-4.3` matches the pinned `grok-4.20-0309-non-reasoning` short-context price: $1.25 input, $2.50 output, and $0.20 cache read, with the same doubling at 200,000 prompt tokens. Context is 1M tokens. It accepts `reasoning.effort` `none`, `low`, `medium`, `high`, and `xhigh`, and `none` is the only value that turns reasoning off. Default effort is `low`. Batch requests are 20% below standard rates. Citation: `https://docs.x.ai/developers/models/grok-4.3`.

xAI's models page still recommends `grok-4.7` for code and chat. Keep `xai-grok-quality` on `grok-4.7`.

`RESPONSES_MODELS` in `adapters/xai.ts` and `XAI_REASONING_MODELS` in `policy/policy-route-catalog.ts` are `grok-4.5`, `grok-4.6`, and `grok-4.7`. `XAI_REASONING_EFFORTS` is `low`, `medium`, and `high`. A `grok-4.3` pin with the current code takes the Chat Completions path and cannot send `none`. xAI's docs index calls Chat Completions the legacy endpoint and does not give it a shutdown date.

Before replacing the conservative model, accept `grok-4.3` on `/v1/responses` and allow effort `none` for that model only. Pin the conservative route to `none` so completion charges exclude reasoning tokens. Keep `grok-4.20-0309-non-reasoning` on Chat Completions until that path is gone.

### `gpt-6-luna` for `openai-compatible-conservative`

`gpt-6-luna` lists at $0.10 input, $0.50 output, $0.01 cache read, and $0.125 for a 30-minute cache write. `gpt-4o-mini` remains $0.15 / $0.60 and is not on the OpenAI shutdown table read on 27 November 2026. Citation: `https://developers.openai.com/api/docs/pricing`.

Luna is a reasoning model, and output price includes reasoning tokens. Replacing `gpt-4o-mini` on the conservative JSON route can cost more than the list-price gap if the default effort thinks. `OPENAI_REASONING_MODELS` does not include Luna, so today's adapter would omit `reasoning_effort`.

Enable Luna only after a governed JSON schema call shows the reasoning-token count and the resulting reservation. Extend the reasoning allowlist in that same change if the call must send `low`. Keep `gpt-4o-mini` until that measurement exists.

### Gemini 4 Argon and Carbon after 1 December 2026

`gemini-4-argon` and `gemini-4-carbon` are $2.00 / $10.00, cache read $0.10, through 30 November 2026, then $4.00 / $20.00 and cache read $0.20. They share the Gemini 4 output-hop and `thinkingLevel` limits described for Hydrogen. Citation: `https://aistudio.google.com/docs/pricing`.

Read the price page again on or after 1 December 2026 before any pin. At the post-promo output rate they cost more per output token than `gemini-3.1-pro-preview` and more than Hydrogen. Consider them only when a measured task needs that model after the Hydrogen continuation work exists.

## Tiered long-context rates

`calculatePrice` in `routing/pricing.ts` takes `promptTokens`, `completionTokens`, `cacheReadTokens`, and `cacheWriteTokens`. `promptTokens` is the uncached tail. The function has no threshold and no second rate band. Add the band as optional pricing fields and one size argument. Leave routes without the fields on today's single rate.

### Pricing fields

Add these keys to `PRICING_KEYS` in `policy/policy-route-catalog.ts`. All six are absent, or the first four are present together:

| Field | Type | Role |
|---|---|---|
| `longContextPromptTokenThreshold` | positive safe integer | First boundary of the long band |
| `longContextThresholdInclusive` | boolean | `true` selects the long band at `promptSizeTokens >= threshold`. `false` selects it at `promptSizeTokens > threshold` |
| `longContextInputMicrousdPerMillionTokens` | non-negative safe integer | Long-band input rate |
| `longContextOutputMicrousdPerMillionTokens` | non-negative safe integer | Long-band output rate |
| `longContextCacheReadMicrousdPerMillionTokens` | non-negative safe integer | Required when the short card has `cacheReadMicrousdPerMillionTokens`, otherwise forbidden |
| `longContextCacheWrite5mMicrousdPerMillionTokens` | non-negative safe integer | Required when the short card has `cacheWrite5mMicrousdPerMillionTokens`, otherwise forbidden |

`validatePricing` rejects a partial set, a zero threshold, a non-boolean inclusive flag, and a long cache rate whose short counterpart is absent. A route whose `limits.maxPromptTokens` is below its threshold does not get these fields. The xAI conservative ceiling of 12,000 tokens stays on the short card.

Committed bands, in micro-USD per 1M tokens:

| Route | Threshold | Inclusive | Long input | Long output | Long cache read | Long 5-minute write |
|---|---:|---|---:|---:|---:|---:|
| `openai-compatible-quality` | 272000 | `false` | 4000000 | 15000000 | 200000 | 5000000 |
| `xai-grok-quality` | 200000 | `true` | 4000000 | 12000000 | 1000000 | absent |
| `google-gemini-quality` | 200000 | `false` | 4000000 | 18000000 | 400000 | absent |

OpenAI's published short context is at most 272,000 input tokens, so 272,000 stays short and 272,001 is long. xAI bills the higher rate when the prompt reaches 200,000, so 200,000 is long. Gemini 3.1 Pro lists `<= 200k` at the short rate and `> 200k` at the long rate, so 200,000 stays short. `claude-sonnet-5-5` has no second band. Hydrogen's card is flat. Haiku's 100,000-token step stays unreachable behind the 12,000-token ceiling in its section above.

### Prompt size

`calculatePrice` and `calculateReservationPrice` take `promptSizeTokens`. When the pricing object has a threshold, an omitted `promptSizeTokens` throws `TypeError`. When it has no threshold, the argument is ignored.

`promptSizeTokens` is the provider prompt size: uncached input plus cache-read tokens plus cache-write tokens. Adapters already split that total into `usage.promptTokens`, `usage.cacheReadTokens`, and `usage.cacheWriteTokens`. Callers pass the following values:

- `assembleReconciledCharge` in `ledger/ledger-budget.ts`, for `usage.source === 'provider'`: the sum of those three usage fields. That sum is the provider-reported size. Do not add a new usage field.
- `calculateReservationPrice`: its own `promptTokens` argument, the estimated full prompt. In the `cacheWriteEligible` branch the billed prompt is `0` and the write count is the full prompt. The size is still the full prompt, not `0`.
- The affordability estimate in `routing/routing.ts` and the tier-2 estimate in `governor/governor-result.ts`: `estPromptTokens`, passed as both `promptTokens` and `promptSizeTokens`. Those estimates have no cache split.

The selected band's input, output, cache-read, and cache-write rates price every token in the call. A size one token over the boundary does not keep the first threshold tokens on the short rate. A reservation uses the band selected by its estimate. Reconciliation uses the band selected by the provider-reported size, so a short estimate followed by a long provider size settles at the long rate.

The handbook rate table stays the short-context card. The long-band numbers live on the route and in the narrative paragraphs of `PROVIDER-CAPABILITIES.md`.

### Tests

Add these cases to `routing/tokenizer-pricing.spec.mjs`, using the micro-USD rates in the table above:

- A route with no threshold and no `promptSizeTokens` keeps today's price. A supplied size does not change it.
- A threshold with `promptSizeTokens` omitted throws `TypeError`.
- OpenAI size `272000` uses the short rates. Size `272001` uses the long input, output, cache-read, and cache-write rates on every corresponding token.
- xAI size `199999` uses the short rates. Size `200000` uses the long input, output, and cache-read rates. The result has no cache-write component.
- Gemini size `200000` uses the short rates. Size `200001` uses the long input, output, and cache-read rates.
- `calculateReservationPrice` with `cacheWriteEligible: true` and estimated prompt `272001` on the OpenAI band reserves the whole prompt as a long-band cache write. Estimated prompt `272000` reserves it as a short-band write.
- `validatePricing` rejects a long input without a threshold, a threshold without `longContextThresholdInclusive`, a long cache read on a card with no short cache read, and a missing long cache read on a card that has a short cache read.

Until those tests pass, keep the short-context card and the existing note in `PROVIDER-CAPABILITIES.md`. Do not raise a route ceiling further past its threshold as a side effect of a model swap.

## Leave deferred

These published features do not fit the current reserve-and-execute path:

- Batch, Flex, Fast, Priority, and Ultrafast service tiers.
- Anthropic 1-hour cache writes and OpenAI 12-hour cache writes. The adapters price the 5-minute and 30-minute tiers they send.
- Echoing `reasoning.encrypted_content` from `grok-4.7`. Single-turn execution can ignore it. A multi-turn client has to return those items unchanged.
- Limited-availability Claude Mythos models.
- The route-order change in `docs/backlog.md`.
