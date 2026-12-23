# ADR-0001: Do Not Map Directory `max_output_tokens` to `TakoModel.maxTokens`

- Status: Accepted
- Date: 2026-12-24

## Context

In DeepSeek Harness (`@deepseek-ai/dsh`), `llm-pi-ai` distinguishes between a model's capability fallback (`defaultMaxTokens`, which does not become a request default) and an explicit per-model `maxTokens` entry in `providers.<route>.models` (which `llm-pi-ai` records in `configuredMaxTokens` and exposes as `LlmResolvedModelInfo.defaultMaxTokens`, materializing `header.config.maxTokens` on every request).

`@deepseek-ai/dsh-compaction-basic` then subtracts that per-request `maxTokens` (`O`) and `headroomTokens` (`B = 65,536`) from `contextWindow` (`W`) to compute automatic compaction pressure:

- `messageBudgetTokens = W - O`
- `pressureBudgetTokens = W - O - 65,536`
- `thresholdTokens = floor(min(W * 0.8, pressureBudgetTokens))`

When `pressureBudgetTokens <= 0`, `resolveCompactSpec()` throws `TargetPressureConfigError`. The `agent/pre-step` hook catches and suppresses that error after one warning, disabling both tool-result pruning and LLM summarization for the entire turn.

Tako's `GET /api/pricing` applies `DefaultClientContextWindowCap = 400,000` to `context_window` while continuing to publish the model's raw physical `max_output_tokens` under its native window (for example, `deepseek-v4.1-flash` and `deepseek-v4.1-flash-1214` publish `context_window: 400,000` with `max_output_tokens: 384,000`; `gemini-4-carbon` publishes `400,000` / `262,144`; `minimax-m4` publishes `400,000` / `131,072`).

Because `toModel()` previously copied `model.max_output_tokens` directly into `TakoModel.maxTokens`:

1. `deepseek-v4.1-flash` and `deepseek-v4.1-flash-1214` resolved `pressureBudgetTokens = 400,000 - 384,000 - 65,536 = -49,536 <= 0`, silently disabling step-to-step automatic compaction completely (observed in production on 2026-12-23: 1 turn, 311 steps, 98% context, zero proactive compaction).
2. `gemini-4-carbon` collapsed its compaction threshold from `320,000` (80%) to `72,320` (18.1%), and `minimax-m4` collapsed to `203,392` (50.8%).

## Decision

`toModel()` in `src/catalog.ts` MUST NOT populate `TakoModel.maxTokens` from `/api/pricing`'s `max_output_tokens`. Only explicit operator/user `overrides.<id>.maxTokens` in `buildCatalog()` may set per-model `maxTokens`.

Omitting `maxTokens` aligns `providers.tako` with `llm-pi-ai`'s built-in catalog semantics: requests omit an artificial output cap (matching the 40+ Tako models that do not publish `max_output_tokens`), and `compaction-basic` triggers cleanly at 80% of `contextWindow` (`320,000` on 400K models, `480,000` on 600K models).

## Why Not (Rejected Alternatives)

1. **Clamp `maxTokens` in `toModel()` (e.g. `min(max_output_tokens, 65_536)` or `contextWindow / 4`)**:
   - Rejected. Even a 64K cap reduces a 400K model's compaction threshold from 80% (`320,000`) to 67.2% (`268,928`), creates inconsistent thresholds between models with and without `max_output_tokens`, forces an explicit `max_tokens` wire parameter onto requests that do not need one, and still misuses a deployment request-cap slot for catalog metadata.
2. **Lower or strip `max_output_tokens` in Tako gateway `GET /api/pricing`**:
   - Rejected as the primary fix. Tako's Model Square Web UI (`model-details.tsx`) renders `max_output_tokens` directly as the model's physical output specification. Mutating or hiding it on the server would distort the public model spec to work around a DSH-specific `llm-pi-ai` mapping bug.
3. **Patch upstream `@deepseek-ai/dsh-compaction-basic` in `dsh-tako-desktop`**:
   - Rejected. `compaction-basic` is upstream `deepseek-ai/deepseek-harness` core with intentional contract tests for `reservedCompletionTokens`. Forking core compaction logic would cause recurring upstream sync conflicts and leave CLI users installing `dsh-tako` on official `@deepseek-ai/dsh` broken.
