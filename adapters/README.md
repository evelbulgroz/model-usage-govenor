# Model Provider Adapters (`packages/model-usage/adapters/`)

Allowlisted outbound adapters translating governor requests into provider wire protocols and reporting usage.

## Key Files & Entrypoints

- `packages/model-usage/adapters/adapter-contract.ts` — Normalized `ModelAdapter` interface, request/response types, request-ID sanitization (`validateProviderRequestId`), and malformed-output excerpt bounds.
- `packages/model-usage/adapters/google.ts` — Google Gemini API live adapter (`GoogleModelAdapter`).
- `packages/model-usage/adapters/openai-compatible.ts` — OpenAI Chat Completions live adapter (`OpenAICompatibleModelAdapter`).
- `packages/model-usage/adapters/xai.ts` — xAI `/v1/responses` and Chat Completions live adapter (`XaiModelAdapter`).
- `packages/model-usage/adapters/anthropic.ts` — Anthropic Messages API live adapter (`AnthropicModelAdapter`).
- `packages/model-usage/adapters/copilot.ts` — Disabled placeholder (`CopilotModelAdapter`, throws on construction until capability evidence exists).
- `packages/model-usage/adapters/fake.ts` — Deterministic in-memory `FakeModelAdapter` for offline unit and integration tests.

## Codex segment transport

[`CodexSegmentAdapter`](codex-segment.ts) is an internal, offline-tested transport component for the headless pilot. It is not a `ModelAdapter`, is not registered as a route, and does not spawn directly. Its trusted launch supervisor must own durable reservation and launch intent, isolated configuration and credential injection, private schema/result files, and bridge fencing and process-tree cleanup. The adapter sends the prompt on stdin, bounds JSONL and final-output reads, and validates the structured final artifact.

The segment may pin `reasoningEffort`; the governor binds it in the approved
input hash and the adapter sets `model_reasoning_effort` explicitly. Omitting
it preserves the existing CLI default and is not evidence that reasoning
settings match an API route.

The internal no-bridge smoke launcher requires an operation-bound `smoke`
reservation and an offline fixture dialer. Its fixed
[`pilot-smoke-sandbox.ts`](pilot-smoke-sandbox.ts) configuration starts Codex
with an empty working directory, no checkout or MCP mount, a private
loopback-only relay, and only the dedicated Codex key. The launch digest
binds the sandbox command template and binary, companion, and trust-root pins.
The relay closes before verified settlement. This launcher does not enable
live smoke dispatch.

The segment result preserves reported token totals and their subdivisions, without inferring physical calls or pricing the turn as one API request. Missing or partial usage requires the caller to retain the reservation. Only explicit supervisor proof of no launch or a local pre-launch rejection sets `executionProvenFalse`. An unverified process remains an active hold. The internal governor composition uses a durable pilot ledger and has fake-launcher tests; the pilot still needs a qualified live supervisor and routing.

## Core Invariants

1. **Allowlisted Provider Boundary:**
   - `packages/model-usage/adapters` is the sole `allowedAdapterRoots` entry in `.agents/model-usage-policy.json`. Direct provider host URLs and credential environment variables (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `ANTHROPIC_API_KEY`) are forbidden outside this directory.

2. **Provider-Specific Reasoning & Prompt-Cache Accounting:**
   - **Google Gemini (`google.ts`):** Accounts for thinking tokens within completion tokens as `Math.max(totalTokenCount - promptTokenCount, candidatesTokenCount + thoughtsTokenCount)`. Valid `cachedContentTokenCount` within `promptTokenCount` is subtracted afterward and priced at the route's cache-read rate when configured. `thinkingConfig.thinkingLevel` follows declared route `reasoning.effort` (`minimal` on conservative, `low` on quality).
   - **OpenAI (`openai-compatible.ts`):** `gpt-6.2-sol` sends explicit cache breakpoints and `reasoning_effort: 'low'`. Prompts up to 272,000 tokens price `cached_tokens` at $0.10/1M and `cache_write_tokens` at $2.50/1M. Above that, the whole request uses $4.00 input, $0.20 cache read, $5.00 cache write, and $15.00 output. `gpt-4o-mini` has no cache rates and bills all prompt tokens at the input rate.
   - **xAI (`xai.ts`):** `grok-4.7` posts to `/v1/responses` with `store: false`, `reasoning.effort: 'low'`, and `prompt_cache_key` set to `operationId`; `output_tokens` already includes reasoning tokens. Cached input is $0.50/1M below 200,000 tokens and $1.00/1M at 200,000 and above. The reservation adds 1,280 input tokens, and that reserved size selects the input rate, for `grok-4.5`, `grok-4.6`, and `grok-4.7`. Reconciliation prices a reported cache read on the selected band. `grok-4.20` uses Chat Completions with `x-grok-conv-id` set to `operationId` ($0.20/1M cache-read rate) and has no input overhead.
   - **Conservative Fallback:** If any adapter receives missing, negative, or non-integer token metrics, usage reconciles to `undefined` so the ledger retains the full worst-case reservation charge.
