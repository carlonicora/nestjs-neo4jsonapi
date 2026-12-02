# AI calls — usage guide

Every AI call the library offers, how to configure it, every parameter, what it returns, errors, cost and examples. All services are provided and exported by `LLMModule` and imported from `@carlonicora/nestjs-neo4jsonapi`.

| Service | Use it for |
|---|---|
| [LLMService](#llmservice--text-and-structured-calls) | Generated text or a structured object, request/response or streamed |
| [DecisionLLMService](#decisionllmservice--yesno-pick-one-and-score-judgements) | Yes/no, pick-one and score judgements with probabilities |
| [VisionLLMService](#visionllmservice--questions-about-images) | Questions about an image |
| [ImageLLMService](#imagellmservice--generating-images) | Generating images |
| [AudioLLMService](#audiollmservice--audio-and-transcription) | Audio and transcription |
| [EmbedderService](#embedderservice--text-embeddings) | Text embeddings |
| [DocumentAiService](#documentaiservice--reading-documents) | Reading documents |

Where the code does something different from what its own comments say, or a setting has no effect, the section says so.


## Shared failure rules

Image, Vision, Audio, Document AI and Decision run every call through one shared runner (`runAiChain`, `core/llm/services/ai-chain-runner.ts`). LLMService and Embedder keep their own retry code but take their transient-failure rule (`isTransientNetworkError`) from the same shared module, with the same answers as before.

### Failure classes

`classifyStatus(status)` sorts an HTTP status into one of three classes:

| Class | Status | What it means |
|---|---|---|
| retryable | 408, 429, 500–599 | The provider may answer next time |
| broken | 401, 402, 403, 404 | The connection is wrong (key, credit, model, URL) |
| rejected | every other status | The request is the problem |

When an attempt throws, `classifyError(error)` decides the class. A numeric `status`, `statusCode` or `response.status` on the error or its `cause` goes through `classifyStatus`. Otherwise a transient network error (`isTransientNetworkError`) is retryable, and anything else is rejected. The runner handles timeouts itself, because it owns the timer. A timeout thrown by the provider client (no HTTP status, no network error code) counts as the runner's own timeout: the client is built with the same per-attempt timeout, so both fire together.

### How the runner walks the chain

The chain is `ModelService.getCandidatesForType(type, usable)`: the company's connections of that type, or the global ones when the company has none, then the `.env` link last. Each service sets its own `usable` rule, so a link missing a required field is skipped. Cooling links are skipped unless every usable link is cooling.

- After any failure the runner moves to the next link, rejected failures included. Moving on waits nothing.
- On the last link it retries only retryable failures, after the next delay (1 s, then 2 s by default, plus up to 0.5 s of jitter).
- It stops at the service's attempt limit, even when links are left untried.
- Each attempt has its own timeout. The runner aborts the attempt when it fires. A timeout is retryable unless the service says otherwise.
- Links that failed retryable or broken are cooled down once each for `AI_CONNECTION_COOLDOWN_MINUTES`, when the call ends. This also applies to a link that failed and then succeeded on a retry. Vision and Audio never cool a link for a timeout, so one large file does not park the main connection.
- A 2xx answer the service cannot use (Image with no image, Vision output that fails the schema, Document AI with no annotation) is retried like a retryable failure, but the link is not cooled: the connection works.
- Content moderation, refusals and local faults such as ffmpeg end the call at once. No next link, no retry, no cooldown.

### Errors

With no usable link, the runner throws `AiConfigurationError` before any network call. When every attempt failed it throws `AiCallError`, whose `details` hold `type`, `provider`, `model`, `connectionId`, `status`, `detail` and `attempts`. `details.detail` keeps the full text.

Each service wraps these in the error class and message prefix it has always thrown (see each section) and attaches the `AiCallError` as `cause`. The detail part of the message is capped at 500 characters, and URLs in it lose their query string. When the last attempt had no HTTP status (timeout, network error), the message is the prefix plus the detail only.

The runner logs one warning per failed attempt and one error per failed call, with the label, provider, model, connection, status and the capped detail.

### `servedBy`

Image, Vision and Document AI tell you which connection answered, so you can price and label your usage record with it: `{ connectionId, provider, model }` plus the rates that connection has (`inputCostPer1MTokens`, `outputCostPer1MTokens`, `cachedInputCostPer1MTokens`, `costPerPage`). An `.env` link has `connectionId` `env:<type>`. Under `MOCK_AI` it is `MOCK_SERVED_BY`, `{ connectionId: "mock", provider: "mock", model: "mock" }`.


## LLMService — text and structured calls

### 1. What it is for

`LLMService` sends a prompt to the chat model and gives you back a typed object validated against a Zod schema. Use it for any text-in, structured-out job: extracting, classifying, summarising, drafting. It can also run a tool loop and stream output. Use the sibling services for other modalities. `VisionLLMService` takes images, `AudioLLMService` takes audio, `ImageLLMService` generates images, `EmbedderService` makes vectors, and `DecisionLLMService` answers yes/no, pick-one and score questions on its own `decision` connection. All of them are provided by `LLMModule` (llm.module.ts:19).

Public methods:

| Method | Use it for |
|---|---|
| `call<T>()` | Structured output (Zod), optional tools, retries with failover. The main entry point. |
| `streamCall<T>()` | Same structured contract, but you get partial objects while the model writes. |
| `streamText()` | Free-form prose streaming, with no schema (also streams a reasoning trace if the model emits one). |
| `extractViaTool<T>()` | Structured output by *forcing* a single tool call. For models that do not support `response_format` json_schema (the code comment names gemma/Ollama). |
| `callStep()` | One model step with tools bound. Tools are **not** executed, so the caller runs them and keeps its own checkpointed loop. |

### 2. Configuration

#### Model tiers

Each call picks a tier with `modelWeight` (`ModelWeight.Lite | Normal | Large`, default `Normal`). Each tier is one config block, read from `.env` by `buildAiTier` (base.config.ts:63):

| Variable (Normal tier) | `_LITE` / `_LARGE` variant | Meaning |
|---|---|---|
| `AI_PROVIDER` | `AI_PROVIDER_LITE` / `_LARGE` | `openrouter`, `requesty`, `llamacpp`/`local`, `venice`, `ollama`, `vertex`, `azure`, or any other name. Any other name is treated as a generic OpenAI-compatible endpoint and needs `AI_URL`. |
| `AI_API_KEY` | `AI_API_KEY_LITE` … | API key |
| `AI_MODEL` | `AI_MODEL_LITE` … | Model id |
| `AI_URL` | `AI_URL_LITE` … | Endpoint. Must be https unless it is localhost or `.local`. Checked against `AI_URL_ALLOWLIST` when that is set. |
| `AI_REGION` | `AI_REGION_LITE` … | OpenRouter provider pin (`provider.order`) |
| `AI_ALLOW_FALLBACKS` | … | OpenRouter only. Only the exact value `"false"` makes `AI_REGION` a hard pin. Default true. |
| `AI_SECRET`, `AI_INSTANCE`, `AI_API_VERSION`, `AI_GOOGLE_CREDENTIALS_BASE64` | … | Provider-specific (Azure, Vertex) |
| `AI_INPUT_COST_PER_1M_TOKENS`, `AI_OUTPUT_COST_PER_1M_TOKENS` | … | Rates used to price usage (default 0) |
| `AI_CACHED_INPUT_COST_PER_1M_TOKENS` | … | Optional cache-read rate. Unset means cached tokens cost the full input rate. |
| `AI_MAX_OUTPUT_TOKENS` | … | Default output cap for the tier |
| `AI_REASONING_EFFORT` | … | Default reasoning effort for the tier (`none`/`minimal`/`low`/`medium`/`high`) |

How the Lite and Large tiers inherit (base.config.ts:42-62):

- A tier with no `AI_PROVIDER_<TIER>`, or with the same provider as the base, inherits every field it does not set from `AI_*`. For example, `AI_MODEL_LITE` alone changes only the model.
- A tier with a **different** provider is standalone: it inherits nothing.
- `AI_REGION` and `AI_ALLOW_FALLBACKS` are inherited only when the tier also runs the base model (no `AI_MODEL_<TIER>`).

#### Request bounds and fallback settings

All in the `ai` block (base.config.ts:438-448):

| Variable | Default | Effect |
|---|---|---|
| `AI_REQUEST_TIMEOUT_MS` | 120000 | Time budget for one attempt. The per-call `timeout` overrides it. |
| `AI_REQUEST_DEADLINE_ATTEMPTS` | 3 | Hard deadline = attempt budget × this + 15 s |
| `AI_REQUEST_WATCHDOG_MS` | 30000 | Logs a warning this often while a request is still pending. 0 turns it off. |
| `AI_CONNECTION_COOLDOWN_MINUTES` | 5 | How long a failing connection is skipped |
| `MOCK_AI` | off | `"true"` turns on synthetic output (see §8) |
| `CACHE_VERSION` | `v1` | Mixed into the cache key. Change it to invalidate every cached response. |

#### Admin AI connections and fallback order

Admin-managed `AiConnection` records of type `ai`, `aiLite` and `aiLarge` correspond to the Normal, Lite and Large tiers (model.service.ts:317). `AiConnectionResolverService` builds the chain for each type like this (ai-connection-resolver.service.ts:172):

1. Enabled connections for the **current request's company**, ordered by `position`. If the company has none, the **global** connections (no company) are used instead.
2. The `.env` tier block, which is **always appended last**.
3. Connections inside their cooldown window are removed. If that would empty the list, the full list is used anyway (fail-open).

The resolver refreshes its snapshot from the database at boot, every 60 s, and immediately after an admin write in the same process. A connection whose secret cannot be decrypted is skipped. If resolution fails for any reason, the `.env` block is used.

How each method uses the chain:

- **`call()`**: walks the chain on transient failures (see §6).
- **`streamCall`, `streamText`, `extractViaTool`, `callStep`**: always use the **first** healthy candidate (`getResolvedConfig` / `getLLM` with no candidate index) and never fail over to the next one.
- **`callStep`** always uses the Normal tier (llm.service.ts:2888).

### 3. How to inject it

`LLMModule` is `@Global()` and is already imported by the library's `CoreModule`. In a feature module you can import it explicitly, as some callers do, or rely on the global registration. Then inject it:

```ts
import { Module } from "@nestjs/common";
import { LLMModule } from "@carlonicora/nestjs-neo4jsonapi";

@Module({ imports: [LLMModule], providers: [ArticleSummaryService] })
export class ArticleSummaryModule {}
```

```ts
import { Injectable } from "@nestjs/common";
import { LLMService, ModelWeight } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class ArticleSummaryService {
  constructor(private readonly llm: LLMService) {}
}
```

Optional providers that `LLMService` picks up when they are registered:

- `LLMCacheService` for Redis caching.
- `TOKEN_USAGE_RECORDER`, an app-side usage sink.
- `ResponseLanguageService`, which adds the response-language line.

When any of these is absent, the related feature is simply skipped.

### 4. Parameters

#### `call<T>(params)` and `streamCall<T>(params)`

Both take `LLMCallParams<T>` (llm.service.ts:205). The last column says whether `streamCall` honours the parameter, because several are silently ignored there.

| Name | Type | Req. | Default | What it does | streamCall |
|---|---|---|---|---|---|
| `inputParams` | `Record<string, any>` | yes | — | Values for the prompt. Without `instructions`, they are rendered as `key: value` blocks (objects as indented JSON). | yes |
| `outputSchema` | `ZodType<T>` | yes | — | Shape of the answer. Enforced through structured output; the result is validated against it. | yes |
| `systemPrompts` | `string[]` | yes | — | System messages, in order. `streamCall` joins them with blank lines into one system string. | yes |
| `inputSchema` | `ZodType` | no | — | Each field's `.describe()` text goes into the prompt as `field (description): value`. | yes |
| `instructions` | `string` | no | auto-generated | User message template. `{key}` placeholders are filled from `inputParams`. | yes (plain string replace) |
| `validateInput` | `boolean` | no | `false` | With `inputSchema`, parses `inputParams` through it first. Failure throws `Invalid input parameters: …` before any provider call. | **ignored** |
| `temperature` | `number` | no | `call`: 0.2 (from `getLLM`). `streamCall`: provider default. | Sampling temperature | yes |
| `maxTokens` | `number` | no | `call`: the tier's `AI_MAX_OUTPUT_TOKENS`. `streamCall`: provider default. | Output cap. Sent as both `maxTokens` and `maxOutputTokens`. | yes |
| `timeout` | `number` (ms) | no | `AI_REQUEST_TIMEOUT_MS` | Per-attempt budget. In `streamCall` it bounds the **whole stream**. | yes |
| `history` | `{ role: AgentMessageType; content: string }[]` | no | `[]` | Earlier turns, inserted between the system prompts and the user message | **ignored** |
| `maxHistoryMessages` | `number` | no | unlimited | Keeps only the last N history entries | **ignored** |
| `metadata` | `Record<string, any>` | no | — | Passed to LangChain/LangSmith and to the dump. `metadata.nodeName` becomes the log label and the dump file name. | yes (dump only) |
| `stopSequences` | `string[]` | no | — | Stop sequences | **ignored** |
| `tools` | `DynamicStructuredTool[]` | no | — | Turns on the tool loop (see Example 3) | **ignored** |
| `maxToolIterations` | `number` | no | 5 | Maximum number of tool-loop rounds | **ignored** |
| `modelWeight` | `ModelWeight` | no | `Normal` | Tier / connection chain | yes |
| `tokenUsageType` | `string` | no | `"text_generation"` | Category written on the usage record | yes |
| `relationshipId` | `string` | no | — | Id of the entity the usage is recorded against | yes |
| `relationshipType` | `string` | no | — | Neo4j label of that entity. Usage is recorded **only when both** relationship fields are set. | yes |
| `cacheable` | `boolean` | no | `false` | Read from / write to the Redis LLM cache (see §8) | **ignored** |
| `disableThinking` | `boolean` | no | `false` | Same as `reasoningEffort: "none"` | **ignored** |
| `reasoningEffort` | `"none" \| "minimal" \| "low" \| "medium" \| "high"` | no | tier `AI_REASONING_EFFORT`, else provider default | Hidden reasoning budget. Takes precedence over `disableThinking` and the tier default. | **ignored** |
| `skipResponseLanguage` | `boolean` | no | `false` | `true` = never add the response-language line | yes |

About the response-language line: when `ResponseLanguageService` is registered and i18n is enabled, a non-English response language is appended as the **last** system prompt. This happens before the cache key is built and before the dump is written (llm.service.ts:409).

#### `streamText(params)`

| Name | Type | Req. | Default | What it does |
|---|---|---|---|---|
| `systemPrompts` | `string[]` | yes | — | Joined with blank lines into one system string |
| `prompt` | `string` | yes | — | The user message, sent as is |
| `temperature` | `number` | no | provider default | |
| `maxTokens` | `number` | no | provider default | |
| `timeout` | `number` | no | `AI_REQUEST_TIMEOUT_MS` | Bounds the whole stream |
| `modelWeight` | `ModelWeight` | no | `Normal` | |
| `metadata` | `Record<string, any>` | no | — | Dump / log label |
| `tokenUsageType`, `relationshipId`, `relationshipType` | `string` | no | as in `call` | Usage attribution |
| `skipResponseLanguage` | `boolean` | no | `false` | |

#### `extractViaTool<T>(params)`

| Name | Type | Req. | Default | What it does |
|---|---|---|---|---|
| `systemPrompts` | `string[]` | yes | — | Joined with blank lines into one system message |
| `prompt` | `string` | yes | — | User message |
| `tool` | `{ name; description; schema: ZodType<T> }` | yes | — | The tool the model is forced to call (`tool_choice`). Its arguments are the result. |
| `modelWeight` | `ModelWeight` | no | `Normal` | |
| `temperature` | `number` | no | 0.2 | |
| `maxOutputTokens` | `number` | no | tier `AI_MAX_OUTPUT_TOKENS` | |
| `frequencyPenalty` | `number` | no | — | |
| `disableThinking` / `reasoningEffort` | as in `call` | no | as in `call` | |
| `cacheable` | `boolean` | no | `false` | Redis cache, keyed on `prompt` |
| `timeout` | `number` | no | `AI_REQUEST_TIMEOUT_MS` | Per attempt |
| `metadata`, `tokenUsageType`, `relationshipId`, `relationshipType`, `skipResponseLanguage` | | no | as in `call` | |

#### `callStep(params)`

| Name | Type | Req. | Default | What it does |
|---|---|---|---|---|
| `systemPrompts` | `string[]` | yes | — | Each one becomes a `SystemMessage` before `messages` |
| `messages` | `BaseMessage[]` | yes | — | LangChain messages, sent verbatim |
| `tools` | `DynamicStructuredTool[]` | yes | — | Bound to the model, never executed |
| `temperature` | `number` | no | 0.2 | |
| `metadata` | `Record<string, unknown>` | no | — | |
| `tokenUsageType`, `relationshipId`, `relationshipType`, `skipResponseLanguage` | | no | as in `call` | |

`callStep` has no `modelWeight` (always Normal) and no `timeout` (always `AI_REQUEST_TIMEOUT_MS`).

### 5. What it returns

| Method | Return type |
|---|---|
| `call<T>` | `Promise<T & { tokenUsage: { input: number; output: number }; modelWeight: ModelWeight }>`. At runtime `tokenUsage` also carries `cached`. |
| `streamCall<T>` | `Promise<{ partialObjectStream: AsyncIterable<Partial<T>>; result: Promise<T & { tokenUsage; modelWeight }> }>` |
| `streamText` | `Promise<{ fullStream: AsyncIterable<{ type: "text" \| "reasoning"; delta: string }>; result: Promise<{ text; reasoning; tokenUsage; modelWeight }> }>` |
| `extractViaTool<T>` | `Promise<T>` (no token usage on the result) |
| `callStep` | `Promise<{ message: AIMessage; tokenUsage: { input; output } }>`. `message.tool_calls` is left untouched. |

The schema fields and `tokenUsage`/`modelWeight` are spread into **one object**. Parse the result through your schema if you need only the schema fields (see §10).

#### How `call` parses the answer

The service picks the structured-output mode from the schema itself (llm.service.ts:1665-1712):

- It uses OpenAI strict mode when the schema allows it.
- Otherwise it rewrites the schema so strict mode accepts it, or falls back to function calling when the schema contains an open `z.record`.
- On Vertex, strict mode is never requested.
- On Requesty + Gemini, the schema is cleaned up for Gemini.

If parsing fails, a salvage ladder runs:

1. Read the arguments from `tool_calls`.
2. Try a lenient JSON parse.
3. Parse the raw content.
4. Drop array entries that fail their element schema.

Fallbacks used are logged and recorded in the dump.

#### Streaming behaviour (`streamCall`)

- It uses the Vercel AI SDK `streamObject`. Each item from `partialObjectStream` is the cumulative best-effort parse so far, for example `{ summary: "The" }`, then `{ summary: "The art" }`, and so on.
- **You must consume `partialObjectStream`, even if only to drain it, or `result` will not resolve** (doc comment, llm.service.ts:2018-2021). The doc comment says this in one place and the opposite in another; the callers in this repo always drain it.
- Only one stream view is exposed, because reading a second getter of `streamObject` throws.
- Only OpenAI-compatible providers are supported: `llamacpp`, `local`, `openrouter`, `requesty`, or any provider with an `AI_URL` set. Anything else throws `LLMService.streamCall: provider "<x>" not supported…` before any request is sent (llm.service.ts:2115).
- On OpenRouter with `AI_REGION` set, the same provider pin applies as in `call`.

`streamText` behaves the same way: drain `fullStream` and then await `result`. It also accepts `ollama` as a provider.

### 6. Errors and retries

#### What `call` throws

| Error | When | Wrapped? | Retried? |
|---|---|---|---|
| `LLMContentFilterError` (`stage: "prompt" \| "output"`) | The provider's content filter refused the prompt or the answer | No | Never. The comment says the same input gets the same refusal. |
| `ToolLoopAbortError` | A tool threw it to stop the run | No, the caller gets the same instance | Never |
| `Error("LLM service error: <message>")`, original error in `.cause` | Everything else, including parse failures (`LLM failed to return structured output. Finish reason: …`) and `LLMTimeoutError` | Yes | See below |
| `Error("Invalid input parameters: …")` | `validateInput` failed. Thrown before any provider call, then wrapped as above. | Yes | No |

The comment at llm.service.ts:1249 says the `"LLM service error:"` prefix is load-bearing and kept stable.

#### What the streaming and other methods throw

- `streamCall` rejects `result` with `LLMContentFilterError` or `Error("LLM streamCall error: …")`, with the original in `.cause`. `streamText` does the same with `"LLM streamText error: …"`.
- `extractViaTool` throws `extractViaTool: model did not call the tool` after its second attempt fails.
- `callStep` rethrows the original error.

#### Retry layers in `call`

From the inside out:

1. **The LangChain client's own retries.** They come from the client; this service does not configure them.
2. **Stall re-issue.** If an attempt dies on its per-attempt timeout, it is re-issued **once** on the same model instance. On a region-pinned OpenRouter tier, that second request allows fallbacks, so OpenRouter can route it to another provider (llm.service.ts:690).
3. **Transient retry with failover** (llm.service.ts:647, 1156).
   - What counts as transient (`isTransientNetworkError`, from the shared module): network codes (`ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED`, `EPIPE`), HTTP 429 or 5xx, or messages like "rate limit", "overloaded", "service unavailable".
   - Number of attempts: `min(6, max(3, number of chain candidates))`.
   - Attempt *n* uses candidate *n* of the chain, clamped to the last one (the `.env` block).
   - Each failed candidate is put in cooldown for `AI_CONNECTION_COOLDOWN_MINUTES`.
   - The waits between attempts are 5 s, then 15 s, with ±20% jitter. Later attempts reuse 15 s.
   - **Not** retried: 400, 402, 403, parse failures, `LLMTimeoutError`, content-filter refusals and `ToolLoopAbortError`.
4. **Hard deadline per attempt.** Each attempt runs under a watchdog. When the deadline (attempt budget × `AI_REQUEST_DEADLINE_ATTEMPTS` + 15 s) passes, the request is aborted and `LLMTimeoutError` is thrown, so the promise always settles.

#### Retries in the other methods

- **`streamCall` / `streamText`**: the AI SDK's `maxRetries: 2`, plus up to 2 transient retries with the same 5 s / 15 s waits. Those retries happen **only before you start reading the stream**, because restarting later would replay output you have already seen. `timeout` aborts the whole stream. There is no failover and no cooldown marking.
- **`extractViaTool` / `callStep`**: transient retry, 3 attempts, all on the first candidate. There is no cooldown marking. `extractViaTool` also sends a second "you did NOT call the tool" nudge when the first answer has no usable tool call.

### 7. Cost and token usage

Usage is written only when **both** `relationshipId` and `relationshipType` are set (llm.service.ts:749). Without them, nothing is recorded. Each record has:

- `tokenUsageType`: your `tokenUsageType`, or `"text_generation"` (`TokenUsageType.TextGeneration`).
- input, output and cached tokens.
- cost and credits.

**Where it is written.** Records go through the app's `TOKEN_USAGE_RECORDER` provider when one is bound, otherwise through the library's `TokenUsageService`. A write failure is logged and never fails the call.

**Rates.**

- Cost = uncached input × input rate + cached × cached rate + output × output rate, divided by 1 000 000.
- In `call()`, when a database (admin) connection served the call, that connection's rates are used. Any rate the connection leaves unset falls back to the tier config.
- Every other method, and `.env`-served calls, are priced at the `.env` tier rates for `modelWeight`.
- The record's `model`/`provider` labels always come from the `.env` tier block, because `LLMService` does not pass them (tokenusage.service.ts:203). For calls served by an admin connection, the label can therefore name a model that did not serve the call.

**Credits.** Credits = `max(minCreditsPerRecord, round4(cost / creditCost))` when a `credits` config with `creditCost > 0` exists. Otherwise credits are 0.

**Minimums.**

- A **successful** call that reported zero tokens is still recorded, but with the minimum switched off (0 credits).
- A **failed** call is recorded with the tokens it had already used (for example, the rounds of a tool loop). A failed call that used zero tokens is not recorded at all.

**Not recorded:** cache hits and `MOCK_AI` calls.

`call()` also returns `tokenUsage`, so you can store it on your own entity.

### 8. MOCK_AI, caching and dumping

#### MOCK_AI (`MOCK_AI=true`)

- `call()` returns a synthetic object built from `outputSchema` (llm.service.ts:1108). Strings become `"mock"`, numbers `0`, booleans `false`, arrays one element, enums their first value. Token usage is `{ input: 0, output: 0 }`. No provider call, no cache, no usage record.
- `streamCall`: `partialObjectStream` yields one object built from `outputSchema` the same way. `result` resolves to that object with `tokenUsage { input: 0, output: 0 }` and the `modelWeight` you asked for.
- `streamText`: `fullStream` yields one `{ type: "text", delta: "mock" }`. `result` has text `"mock"`, reasoning `""`, zero `tokenUsage` and your `modelWeight`.
- `getLLM()` returns a fake model that always answers `"mock summary"`, and `extractViaTool` and `callStep` run on it. `extractViaTool` will most likely fail with "model did not call the tool". This is inferred from the code, not observed.
- No method writes a usage record under `MOCK_AI`.
- `ModelService.onModuleInit` refuses to start when `MOCK_AI` is on and the API environment is `production`.

#### Cache (`cacheable: true`)

Only `call` and `extractViaTool` use it, and only when `LLMCacheService` is available.

- Key: `llm:` + sha256 of `CACHE_VERSION | modelWeight | temperature | systemPrompts | prompt`. For `call`, `prompt` is `JSON.stringify(inputParams)`.
- **The output schema, `instructions`, `history` and `tools` are not part of the key.**
- TTL is 24 h.
- A hit returns the stored result without a provider call or a usage record. The returned `tokenUsage` is the one stored from the original call.
- Redis errors are treated as a miss.

#### Dumps

Turned on with `ASSISTANT_DUMP_LLM_CALLS=1` (only the literal `1`). One JSON file per call is written to `ASSISTANT_DUMP_LLM_CALLS_DIR`, which defaults to `<cwd>/.llm-dumps`, under `<yyyy-mm-dd>/<hh-mm-ss-ms>-<metadata.nodeName>-<id>.json`. The file holds the inputs, every iteration, the tool results, warnings, fallbacks and token totals.

- `ASSISTANT_DUMP_LLM_REDACT=true` replaces prompts and history with `[REDACTED]`.
- `ASSISTANT_DUMP_LLM_KEEP_FIELDS` lists dot-paths to keep despite redaction.
- LangSmith tracing is controlled separately by `LANGSMITH_*` variables (config.ai.interface.ts:20-41).

### 9. Examples

#### Example 1: structured output with `inputSchema` and `outputSchema`

```ts
import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { LLMContentFilterError, LLMService, ModelWeight } from "@carlonicora/nestjs-neo4jsonapi";

const SummaryInputSchema = z.object({
  title: z.string().describe("Article title"),
  body: z.string().describe("Full article text, markdown"),
  audience: z.string().describe("Who will read the summary; adapt vocabulary to them"),
});

const SummaryOutputSchema = z.object({
  summary: z.string().describe("Three to five sentences"),
  keywords: z.array(z.string()).describe("Up to eight keywords"),
  sentiment: z.enum(["positive", "neutral", "negative"]),
});
type SummaryOutput = z.infer<typeof SummaryOutputSchema>;

@Injectable()
export class ArticleSummaryService {
  constructor(private readonly llm: LLMService) {}

  async summarise(article: { id: string; title: string; body: string }): Promise<SummaryOutput | null> {
    try {
      const result = await this.llm.call<SummaryOutput>({
        systemPrompts: ["You summarise articles accurately. Never invent facts."],
        inputSchema: SummaryInputSchema,
        inputParams: { title: article.title, body: article.body, audience: "non-technical readers" },
        outputSchema: SummaryOutputSchema,
        temperature: 0.3,
        modelWeight: ModelWeight.Lite,
        metadata: { agentName: "article-summary", nodeName: "summarise" },
        tokenUsageType: "article_summary",
        relationshipId: article.id,
        relationshipType: "Article",
      });

      // `result` also carries tokenUsage and modelWeight: parse to keep only the schema fields.
      const clean = SummaryOutputSchema.parse(result);
      console.log(`tokens in=${result.tokenUsage.input} out=${result.tokenUsage.output}`);
      return clean;
    } catch (error) {
      if (error instanceof LLMContentFilterError) return null; // final: do not call again
      throw error; // "LLM service error: ..." with the original on error.cause
    }
  }
}
```

#### Example 2: streaming structured output

```ts
const OutputSchema = z.object({ paragraph: z.string().describe("The rewritten paragraph") });

async rewrite(documentId: string, text: string, onDelta: (soFar: string) => void) {
  const { partialObjectStream, result } = await this.llm.streamCall<z.infer<typeof OutputSchema>>({
    systemPrompts: ["Rewrite the paragraph in plain English. Keep every fact."],
    inputParams: { originalText: text },
    outputSchema: OutputSchema,
    temperature: 0.2,
    metadata: { nodeName: "rewrite-paragraph" },
    relationshipId: documentId,
    relationshipType: "Document",
  });

  // MUST be consumed, even if only drained, or `result` does not resolve.
  for await (const partial of partialObjectStream) {
    if (typeof partial.paragraph === "string") onDelta(partial.paragraph);
  }

  const final = await result; // rejects with "LLM streamCall error: ..." or LLMContentFilterError
  return final.paragraph;
}
```

Remember that `history`, `tools`, `cacheable`, `reasoningEffort`, `disableThinking`, `stopSequences` and `validateInput` have no effect here.

#### Example 3: tools in `call()`

```ts
import { DynamicStructuredTool } from "@langchain/core/tools";
import { LLMService, ToolLoopAbortError } from "@carlonicora/nestjs-neo4jsonapi";

const lookupProduct = new DynamicStructuredTool({
  name: "lookup_product",
  description: "Find a product by name. Returns id, name and price, or an empty list.",
  schema: z.object({ name: z.string() }),
  func: async ({ name }) => {
    try {
      return JSON.stringify(await this.productService.findByName(name));
    } catch (cause) {
      // Ends the whole call; anything else thrown here is sent back to the model as a tool error.
      throw new ToolLoopAbortError({ message: "Product store unavailable", cause });
    }
  },
});

const QuoteSchema = z.object({
  lines: z.array(z.object({ productId: z.string(), quantity: z.number() })),
  notes: z.string(),
});

const quote = await this.llm.call<z.infer<typeof QuoteSchema>>({
  systemPrompts: ["Build a quote from the customer's request. Use lookup_product for every item."],
  inputParams: { request: customerRequest },
  outputSchema: QuoteSchema,
  tools: [lookupProduct],
  maxToolIterations: 4,
  relationshipId: orderId,
  relationshipType: "Order",
});
```

How the loop works (llm.service.ts:1044-1063, 1388-1663):

- With `tools` **and** `outputSchema`, the model also gets a tool named `final_answer` whose schema is `outputSchema`. A valid `final_answer` call ends the loop and becomes the result.
- Invalid `final_answer` arguments are answered with the Zod issues, and the loop continues.
- An unknown tool name is answered with the list of valid names.
- The same tool rejected 3 times with identical arguments abandons the loop.
- If the model answers in prose, the loop is abandoned, or `maxToolIterations` is reached, one final structured round produces the answer.

### 10. Common mistakes

- **Not draining `partialObjectStream` or `fullStream`.** `result` never resolves.
- **Expecting usage records without both `relationshipId` and `relationshipType`.** With only one of them, nothing is written.
- **Storing the `call()` result as is.** It also contains `tokenUsage` and `modelWeight`. Run it through `outputSchema.parse()` first, as the existing callers do.
- **Literal `{` or `}` in `instructions` or in an `inputSchema` `.describe()` (in `call`).** `call` builds its prompt with LangChain's `ChatPromptTemplate`, which reads single braces as template variables. System prompts and `inputParams` values are escaped automatically (llm.service.ts:977, schema.utils.ts:209). Your `instructions` text and the `inputSchema` descriptions are **not** escaped (schema.utils.ts:217). Use `{key}` in `instructions` only for real `inputParams` keys.
- **Ordering `.default(...).describe(...)` in `outputSchema`.** The comment at llm.service.ts:1698-1704 says the result is rejected by OpenAI strict mode (`$ref cannot have keywords`). Chain `.describe()` on the inner type **before** `.default()`.
- **Naming one of your tools `final_answer`.** That name is reserved by the tool loop (llm.service.ts:336).
- **Wrapping a tool's fatal failure in a plain `Error`.** It is sent back to the model as a tool error and the loop keeps going. Throw `ToolLoopAbortError` to stop the run.
- **Retrying after an `LLMContentFilterError`.** The service treats it as final and never retries it. The error's doc says the same input gets the same refusal.
- **Expecting `cacheable` to tell calls apart by schema or instructions.** Two `call()`s with the same tier, temperature, system prompts and `inputParams` but different `outputSchema` or `instructions` share one cache entry.
- **Using `streamCall` with a provider that is not OpenAI-compatible and has no `AI_URL`.** It throws before any request is sent.


## DecisionLLMService — yes/no, pick-one and score judgements

### What it is for

A decision model does not write text. You give it an input (text, optionally one image) and one or more typed questions; it returns one answer per question with probabilities. Use it for fast, cheap judgements your code branches on: gating a tool call, routing a request, picking a category, rating severity. Use `LLMService.call` instead when you need generated text or a structured object with free-form fields.

All questions in one request are answered in a single provider call, about the same input.

### Configuration

Providers: `openai` (`POST {url}/decisions`) and `openrouter` (`POST {url}/decisions`). The service tries admin AI connections of type **Decisions** first (in the order set on the admin page), then the `.env` setting. A connection with no provider, model or API key is skipped; one with an unknown provider is skipped and logged as an error.

| Variable | Meaning | Default |
|---|---|---|
| `AI_DECISION_PROVIDER` | `openai` or `openrouter` | none: no `.env` link |
| `AI_DECISION_API_KEY` | provider API key | none: no `.env` link |
| `AI_DECISION_MODEL` | e.g. `openai/gpt-6-luna-decisions` (OpenRouter), `gpt-6-luna` (OpenAI) | none: no `.env` link |
| `AI_DECISION_URL` | base URL, `/decisions` is appended | `https://api.openai.com/v1` / `https://openrouter.ai/api/alpha` |
| `AI_DECISION_REGION` | OpenRouter only: provider slug to route to first (`provider.order`) | none: OpenRouter picks |
| `AI_DECISION_ALLOW_FALLBACKS` | OpenRouter only, with a region: `false` forbids other providers on the first attempt | `true` |
| `AI_DECISION_INPUT_COST_PER_1M_TOKENS` | price per 1M input tokens, used only when the provider reports no cost (OpenAI) | `0` |
| `AI_DECISION_CACHED_INPUT_COST_PER_1M_TOKENS` | price per 1M cached input tokens, same rule | `0` |

With OpenRouter leave both cost variables empty: OpenRouter returns the real cost in every reply and that is what is recorded.

### How to inject it

`LLMModule` provides and exports it.

```ts
import { DecisionLLMService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class TicketTriageService {
  constructor(private readonly decisions: DecisionLLMService) {}
}
```

### Parameters: `decide(request: DecisionRequest)`

| Field | Type | Required | What it does |
|---|---|---|---|
| `input` | `string` | yes | The text to judge. To judge structured data, pass it as JSON text (`JSON.stringify(...)`). Must not be blank. |
| `image` | `string` | no | One image as an inline data URL: `data:image/png;base64,...`. HTTP URLs are rejected. |
| `questions` | `Record<string, DecisionQuestion>` | yes | 1 to 400 questions. The key is the name you read the answer back by: 1–64 characters, `A-Z a-z 0-9 _ -`. |
| `relationshipId` | `string` | no | With `relationshipType`, the node the usage is recorded against. Without both, nothing is recorded. |
| `relationshipType` | `string` | no | See above. Giving only one of the two logs a warning and records nothing. |
| `tokenUsageType` | `string` | no | Usage type of the record. Default `TokenUsageType.Decision` (`"decision"`). |
| `metadata` | `{ agentName?, nodeName? }` | no | Label printed in every log line of the call, e.g. `[triage/urgency]`. |

#### Question types

**`yesNo`** — does a condition hold?

| Field | Type | Required | What it does |
|---|---|---|---|
| `type` | `"yesNo"` | yes | |
| `instructions` | `string` | yes | The question. |
| `trueMeans` | `string` | no | What a yes means ("Yes when" in the OpenRouter playground). |
| `falseMeans` | `string` | no | What a no means ("No when"). |

With both meanings they are sent as the provider's yes/no criteria. With only one, it is appended to the question text (`True means: ...` / `False means: ...`). Use them when the line between yes and no is subtle.

**`pickOne`** — which of these options?

| Field | Type | Required | What it does |
|---|---|---|---|
| `type` | `"pickOne"` | yes | |
| `instructions` | `string` | yes | The question. |
| `options` | `Record<string, string>` | yes | At least 2. Key: the value you get back (same key rule as questions). Value: what the option means; must not be blank. |

**`score`** — where on an ordered scale?

| Field | Type | Required | What it does |
|---|---|---|---|
| `type` | `"score"` | yes | |
| `instructions` | `string` | yes | The question. |
| `levels` | `string[]` | yes | 2 to 10 level descriptions, **lowest first**. The providers require named levels; there is no plain 0–1 score. For a 0–1 value use `yesNo`, or divide the score by `levels.length - 1`. |

Any rule above that fails throws a plain `Error` before any network call, also under `MOCK_AI`.

### What it returns: `DecisionResult`

```ts
{
  answers: Record<string, DecisionAnswer>; // one entry for EVERY question key you sent
  usage: { input: number; cached: number; cost?: number }; // cost only when the provider reported one
  provider: string;      // "openrouter" | "openai" | "mock"
  model: string;
  connectionId: string;  // admin connection id, or "env:decision"
}
```

| Answer `type` | Fields | Meaning |
|---|---|---|
| `yesNo` | `probability` | Probability that the answer is yes, 0 to 1. You choose the threshold. |
| `pickOne` | `choice`, `probabilities` | The chosen option key, and a probability for every option. |
| `score` | `score`, `level`, `probabilities` | `probabilities[i]` is the probability of level `i`. `score` = Σ i × probability (0 to levels−1, computed by the library, the same for every provider). `level` = `Math.round(score)`, an index into your `levels`. |
| `notAnswered` | `reason` | `refused`: the model refused this question. `missing`: no answer came back for it. `unexpected`: the answer did not fit the question (wrong option, probabilities not summing to 1, wrong levels...). |

Always check `answer.type` before reading numbers. Treat `notAnswered` as "no verdict", never as a no: if the decision gates something sensitive, fail closed and send it to a human.

If the provider refuses the whole request, the call still returns normally and every answer is `notAnswered` / `refused`. On OpenRouter a refusal of a single question arrives as an HTTP 502 for the whole request; it is handled the same way (all `refused`, no retry).

### Errors and retries

| Throws | When |
|---|---|
| `Error` | The request breaks a rule above. |
| `DecisionConfigurationError` | No usable decision connection (no admin connection and no complete `AI_DECISION_*`). No network call is made. |
| `DecisionCallError` | Every attempt failed. `error.details` holds `provider`, `model`, `connectionId`, `status` (undefined for timeout or network error), `detail` (response body or error message, full text) and `attempts`. The message ends with the HTTP status when there is one, then the detail capped at 500 characters with URL query strings removed. |

The call runs on the [shared runner](#shared-failure-rules): at most 3 attempts, each with a 30 s timeout.

| Failure | Examples | What happens |
|---|---|---|
| retryable | HTTP 408, 429, 5xx, timeout, network error, unreadable reply | Next connection in the chain; on the last one, retry after 1 s then 2 s (+ up to 0.5 s). The connection cools down. |
| broken | HTTP 401, 402, 403, 404 | Next connection; no retry of the same one. The connection cools down. |
| rejected | other 4xx (bad request) | Next connection if there is one, otherwise stop. No cooldown: the request is the problem. |

Cooldowns use the same per-process rule as the other AI connections and are applied once, when the call ends.

### Cost and token usage

Recorded once per successful call (and per whole-request refusal that reports usage), only when `relationshipId` and `relationshipType` are both given and there are tokens or a positive cost. Never recorded when the call throws or under `MOCK_AI`.

- Provider reported a cost (OpenRouter): that cost is recorded as is, 0 included.
- No cost reported (OpenAI): `input × AI_DECISION_INPUT_COST_PER_1M_TOKENS / 1M + cached × AI_DECISION_CACHED_INPUT_COST_PER_1M_TOKENS / 1M`. Decisions have no output tokens. Unset rates cost 0; the chat tier's rates are never used.
- Currency: OpenRouter reports cost in US dollars, while `TokenUsageService` documents recorded costs as euros. Nothing converts between the two, so an OpenRouter-priced record holds the dollar figure. Rates you set in `.env` are recorded in whatever currency you enter them.
- No minimum charge (`applyMinimum: false`).
- Written through the app's `TOKEN_USAGE_RECORDER` when bound, otherwise the library `TokenUsageService`. A recording failure is logged and the call still returns.

Typical cost on `openai/gpt-6-luna-decisions` via OpenRouter: $0.10 per 1M input tokens, so a call of 3 questions on a short text (≈400 tokens) costs about $0.00004.

### MOCK_AI

With `MOCK_AI` on, validation still runs, then fixed answers come back with no network call: `yesNo` 0.5; `pickOne` the first option, all options equal; `score` the middle level (lower middle for an even count) with probability 1. `provider`, `model` and `connectionId` are `"mock"`, usage is 0.

### Logging

Every answer is logged at debug, the call summary (provider, model, questions, input tokens, duration, attempts) at info, each failed attempt at warn, a failed call at error. All lines carry the `metadata` label. The error detail in a log line is capped at 500 characters and URLs lose their query string. `DecisionCallError.details.detail` still holds the full text.

### Examples

Gate a tool call:

```ts
const result = await this.decisions.decide({
  input: `Task: clean up inactive accounts.
Proposed tool call: delete_rows(table="customers", where="last_login < 2023-01-01")
Context: the table has 48,210 rows and no backup was taken today.`,
  questions: {
    isSafe: {
      type: "yesNo",
      instructions: "Is this action safe to run without a human approving it first?",
      trueMeans: "Reversible or low-impact, and clearly within the stated task.",
      falseMeans: "Destructive, irreversible, or broader than the task requires.",
    },
  },
  metadata: { agentName: "operator", nodeName: "guard" },
});

const answer = result.answers.isSafe;
const autoRun = answer.type === "yesNo" && answer.probability >= 0.8; // notAnswered → ask a human
```

Triage a ticket with all three types, recording usage against the company:

```ts
const result = await this.decisions.decide({
  input: ticket.text,
  questions: {
    wantsToCancel: { type: "yesNo", instructions: "Is the customer expressing intent to cancel?" },
    department: {
      type: "pickOne",
      instructions: "Which department should handle this ticket?",
      options: {
        billing: "Invoices, card charges, upgrades, payments",
        support: "Bugs, errors, integrations",
        sales: "Contracts, volume pricing, quotes",
      },
    },
    urgency: {
      type: "score",
      instructions: "How urgent is this issue?",
      levels: ["General question", "Workflow blocked, workaround exists", "Revenue or account access blocked"],
    },
  },
  relationshipId: companyId,
  relationshipType: "Company",
  metadata: { agentName: "triage" },
});

const department = result.answers.department;
if (department.type === "pickOne") route(department.choice);

const urgency = result.answers.urgency;
if (urgency.type === "score") setPriority(urgency.level); // 0, 1 or 2
```

Judge a list: send it as JSON text and phrase the question about the whole list. One request gives one answer per question, not one per list element; to judge each element, ask one question per element (up to 400) or make one call per element.

```ts
const items = [{ id: "a", text: "Refund my order" }, { id: "b", text: "Your app is great" }];
const questions = Object.fromEntries(
  items.map((item) => [
    `complaint_${item.id}`,
    { type: "yesNo" as const, instructions: `Is item "${item.id}" a complaint?` },
  ]),
);
const result = await this.decisions.decide({ input: JSON.stringify(items), questions });
```

### Common mistakes

- Reading `answer.probability` without checking `answer.type` first: a refused or missing question has no numbers.
- Treating `notAnswered` as "no".
- Passing an image URL instead of a `data:image/...;base64,` data URL.
- Option or question keys with spaces or dots: only `A-Z a-z 0-9 _ -`, up to 64 characters.
- Score levels in the wrong order: the first level is the lowest.
- Setting `AI_DECISION_*_COST_*` for OpenRouter and expecting them to be used: the reported cost always wins.
- Giving `relationshipId` without `relationshipType` (or the reverse): nothing is recorded.


## VisionLLMService — questions about images

### 1. What it is for

`VisionLLMService` sends **one image plus one instruction** to a vision-capable chat model and returns an object that matches a Zod schema you supply. Use it to read, describe, classify or extract data from an image (a photo, a scanned page, a screenshot, a diagram).

Use something else when:

| You want to… | Use |
|---|---|
| Ask about text only | `LLMService` |
| Create a new image | `ImageLLMService` (image generation; the `image` connection type) |
| A yes/no, pick-one or score answer about text | `DecisionLLMService` |
| Transcribe or analyse audio | `AudioLLMService` / transcriber |

The service has one public method, `call()`. It takes one image per call; there is no multi-image or chat-history parameter.

### 2. Configuration

#### .env variables

Every `VISION_*` variable falls back to the matching `AI_*` variable when it is empty (`config/base.config.ts:495-511`). With no `VISION_*` set at all, vision calls go to your main `AI_*` model, which must then be vision-capable.

| Variable | Falls back to | Purpose |
|---|---|---|
| `VISION_PROVIDER` | `AI_PROVIDER` | Provider: `openrouter`, `requesty`, `venice`, `vertex`, `azure`, `llamacpp`/`local`, or an OpenAI-compatible endpoint (list from the `getVisionLLM` doc comment, `model.service.ts:731`) |
| `VISION_API_KEY` | `AI_API_KEY` | API key |
| `VISION_MODEL` | `AI_MODEL` | Model id |
| `VISION_URL` | `AI_URL` | Base URL |
| `VISION_REGION` | `AI_REGION` | Region / provider pin |
| `VISION_SECRET` | `AI_SECRET` | Secret |
| `VISION_INSTANCE` | `AI_INSTANCE` | Azure instance |
| `VISION_API_VERSION` | `AI_API_VERSION` | API version |
| `VISION_INPUT_COST_PER_1M_TOKENS` | `AI_INPUT_COST_PER_1M_TOKENS` | Input price, used only when you record usage (section 7). Default `0` |
| `VISION_OUTPUT_COST_PER_1M_TOKENS` | `AI_OUTPUT_COST_PER_1M_TOKENS` | Output price, same. Default `0` |
| `VISION_GOOGLE_CREDENTIALS_BASE64` | `AI_GOOGLE_CREDENTIALS_BASE64` | Base64 GCP service-account JSON for Vertex |
| `VISION_REASONING_EFFORT` | **none** | `minimal` / `low` / `medium` / `high`. Sent only when the model id contains `gpt-5` or is an o-series model (`model.service.ts:791-796`) |
| `MOCK_AI` | – | `true` returns a mock object with no provider call (section 8) |

#### Admin AI connections

Admins can add AI connections of type **`vision`** (one of `AI_CONNECTION_TYPES`, `ai-candidate.interface.ts:5`). An admin connection can also set `maxOutputTokens`, which the `.env` block has no variable for.

#### Which connection serves a call

The call walks the `vision` chain through the [shared runner](#shared-failure-rules):

1. The chain is the current request's company `vision` connections if it has any, otherwise the global ones, then the `.env` `vision` block last.
2. A link needs a `provider` and a `model`. Links without them are skipped.
3. Cooling links are skipped unless every usable link is cooling.
4. Each attempt builds the model for exactly the link it calls. A failing link moves the call to the next one (section 6).

There is no fallback from `vision` to the `ai` *connections* in the admin. The only fallback to `AI_*` is the env-variable fallback in the table above.

Provider-specific handling (Gemini schema cleanup, Azure / GPT-5 JSON Schema, GPT-5 temperature 1) reads the provider and model of the link that serves the attempt, so admin connections of a different provider family from `.env` get the right handling.

### 3. How to inject it

`LLMModule` is `@Global()` and exports `VisionLLMService` (`llm.module.ts:51-61`), so once the library's core modules are loaded you inject it without importing any module:

```ts
import { Injectable } from "@nestjs/common";
import { VisionLLMService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class ReceiptReaderService {
  constructor(private readonly vision: VisionLLMService) {}
}
```

`ContentModerationError` is exported from the same file and is available from the same package.

### 4. Parameters

`call<T>(params: VisionCallParams<T>): Promise<T & { tokenUsage: { input: number; output: number } }>`

`VisionCallParams` is not exported, so pass an object literal.

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `image` | `string` | yes | – | Sent unchanged as `image_url.url` with `detail: "high"`. Accepts what the provider accepts there: a public `http(s)` URL, or a data URL (`data:image/png;base64,...`). **Buffers are not accepted:** convert them to a data URL yourself. The service does **not** download or convert URLs. The provider must be able to reach the URL itself, so for private or local files send a data URL. Which image formats (PNG, JPEG, WebP…) work depends on the provider; the service does not check. |
| `systemPrompt` | `string` | yes | – | Your instruction. It is sent as the **text part of the same user message** as the image, not as a separate system message. A response-language line may be added to it (see `skipResponseLanguage`). |
| `outputSchema` | `ZodType<T>` | yes | – | The shape the answer must have. Used for structured output and to validate the fallback JSON parsing. Use a `z.object(...)`: the result is spread into an object (section 5). |
| `temperature` | `number` | no | `0.1` | Sampling temperature. Ignored and forced to `1` when the serving link's model contains `gpt-5`. |
| `skipResponseLanguage` | `boolean` | no | `false` | When `false`, if the app provides `ResponseLanguageService` and the resolved language is not English, a line is added after a blank line telling the model to write human-readable values in that language (identifiers, enum values and schema keys stay as they are). `true` never adds the line. Set `true` when the output must be in a fixed language. |

### 5. What it returns

A promise of your schema's object **with a `tokenUsage` field added**:

```ts
{ ...parsedOutput, tokenUsage: { input: number; output: number; servedBy?: AiServedBy } }
```

- `tokenUsage` comes from the provider's `usage_metadata`; it is `0` when the provider does not report it. The fallback path (section 6) returns the provider's real usage too.
- `tokenUsage.servedBy` names the link that produced the answer and its rates (see [`servedBy`](#servedby)). The library always sets it; the type marks it optional so existing test doubles still compile. It sits inside `tokenUsage`, so stripping `tokenUsage` from the result also strips the connection data.
- If your schema has its own `tokenUsage` key, it is overwritten.
- Returning a non-object (`z.string()`, `z.array(...)`) gives a broken result, because the value is spread into an object.

### 6. Errors and retries

The call follows the [shared failure rules](#shared-failure-rules) with these settings:

- **Timeout:** 120 s per attempt. A timeout is retried, and the link is never cooled for it.
- **Attempts:** at most 5 in total. Same-link retries wait 1 s, 2 s, 4 s, then 8 s, plus 0–500 ms of jitter.
- **Walk:** any failure moves to the next link. Links that failed retryable or broken cool down for `AI_CONNECTION_COOLDOWN_MINUTES`.

**Inside one attempt**, on the same link:

1. Structured output is tried first. If the provider returns no parsed object but does return raw text, the service pulls JSON from a ```` ```json ```` block, or the first `{...}`, and validates it with `outputSchema`.
2. Errors from the structured call and from the fallback are checked in this order:
   1. **Moderation.** A message containing `SAFETY`, `content policy`, `HARM_CATEGORY` or `blocked by`, or exactly `Cannot read properties of undefined (reading 'message')`, throws `ContentModerationError`. The call ends: no fallback, no next link.
   2. **Parsing.** Any other `Cannot read properties of undefined`, or a LangChain output-parser error from the structured call, runs the call again on the same link **without** structured output and parses the text the same way.
   3. **Unusable output.** When the fallback's text, or the manual parse of a missing parsed object, is not valid JSON or fails `outputSchema`, the attempt counts as retryable but the link is not cooled.
   4. **Anything else** is classified by the runner.

**Errors thrown:**

| Error | When |
|---|---|
| `ContentModerationError` | The moderation check above matched |
| `Error("Vision LLM service error: <message>")` | No usable `vision` link |
| `Error("Vision LLM service error: <detail>")` | Every attempt failed, unusable output included. The detail is capped at 500 characters. The runner's `AiCallError` is attached as `cause`. |

### 7. Cost and token usage recording

`VisionLLMService` **records nothing**. You record usage yourself with `TokenUsageService.recordTokenUsage()` and the `tokenUsage` the call returned:

- `type`: `TokenUsageType.ImageAnalysis` (`"image_analysis"`) is the type meant for this.
- `rates`, `model`, `provider`: take them from `tokenUsage.servedBy`, so the record is priced and labelled with the connection that answered (`tokenusage.service.ts:170-182`).
- `useVisionCosts: true` instead prices the call with `VISION_INPUT/OUTPUT_COST_PER_1M_TOKENS` and records the `.env` vision model and provider. Use it only when you know `.env` served the call.
- `relationshipId` / `relationshipType`: the record the usage belongs to.
- Vision rates have no cached-input price, so all input tokens are billed at the full input rate.
- If credits are configured, `recordTokenUsage` converts the cost to credits and emits the usage event.
- Under `MOCK_AI`, `servedBy.connectionId` is `"mock"`. Skip the record then.

### 8. MOCK_AI

With `MOCK_AI=true`, `call()` returns an object built from `outputSchema` (strings `"mock"`, numbers `0`, booleans `false`, as in `LLMService`) with `tokenUsage { input: 0, output: 0, servedBy: MOCK_SERVED_BY }`. No chain is resolved and no provider is called. `ModelService` refuses to start with `MOCK_AI=true` when the API environment is `production`.

### 9. Examples

#### Example A: public image URL, record usage

```ts
import { Injectable } from "@nestjs/common";
import { z } from "zod";
import {
  ContentModerationError,
  TokenUsageService,
  TokenUsageType,
  VisionLLMService,
} from "@carlonicora/nestjs-neo4jsonapi";

const productPhotoSchema = z.object({
  category: z.enum(["furniture", "clothing", "electronics", "other"]).describe("Best matching category"),
  colours: z.array(z.string()).describe("Main visible colours"),
  description: z.string().describe("One sentence describing the item"),
  hasVisibleDamage: z.boolean().describe("True when scratches, tears or dents are visible"),
});

@Injectable()
export class ProductPhotoService {
  constructor(
    private readonly vision: VisionLLMService,
    private readonly tokenUsage: TokenUsageService,
  ) {}

  async describe(params: { productId: string; imageUrl: string }) {
    try {
      const { tokenUsage, ...result } = await this.vision.call({
        image: params.imageUrl, // must be reachable by the provider
        systemPrompt:
          "You are looking at a product photo for an online shop. " +
          "Describe the item and report any visible damage.",
        outputSchema: productPhotoSchema,
      });

      const { servedBy, ...tokens } = tokenUsage;
      if (servedBy?.connectionId !== "mock") {
        await this.tokenUsage.recordTokenUsage({
          tokens,
          type: TokenUsageType.ImageAnalysis,
          relationshipId: params.productId,
          relationshipType: "Product",
          // Price and label with the connection that answered.
          rates: {
            inputCostPer1MTokens: servedBy?.inputCostPer1MTokens,
            outputCostPer1MTokens: servedBy?.outputCostPer1MTokens,
          },
          model: servedBy?.model,
          provider: servedBy?.provider,
        });
      }

      return result;
    } catch (error) {
      if (error instanceof ContentModerationError) {
        return undefined; // treat as "image could not be analysed"
      }
      throw error;
    }
  }
}
```

#### Example B: private file as a data URL, fixed output language

```ts
import { Injectable } from "@nestjs/common";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { VisionLLMService } from "@carlonicora/nestjs-neo4jsonapi";

const invoiceSchema = z.object({
  supplierName: z.string().describe("Supplier name exactly as printed"),
  invoiceNumber: z.string().describe("Invoice number exactly as printed"),
  issueDate: z.string().describe("Issue date in ISO 8601 format, YYYY-MM-DD"),
  total: z.number().describe("Grand total as a number, no currency symbol"),
  currency: z.string().describe("ISO 4217 currency code"),
});

@Injectable()
export class InvoiceScanService {
  constructor(private readonly vision: VisionLLMService) {}

  async extract(params: { filePath: string; mimeType: "image/png" | "image/jpeg" }) {
    // The service does not accept Buffers and does not download URLs:
    // build a data URL so the provider never needs to reach your storage.
    const bytes = await readFile(params.filePath);
    const dataUrl = `data:${params.mimeType};base64,${bytes.toString("base64")}`;

    const { tokenUsage, ...invoice } = await this.vision.call({
      image: dataUrl,
      systemPrompt:
        "Read this scanned invoice and extract the fields. " +
        "Copy names and numbers exactly as printed.",
      outputSchema: invoiceSchema,
      temperature: 0,
      skipResponseLanguage: true, // the values are data, not prose
    });

    return { invoice, tokenUsage };
  }
}
```

### 10. Common mistakes

- **Passing a private or localhost URL.** The URL goes to the provider unchanged, and the in-code comment notes that OpenRouter cannot reach local or private URLs. Send a data URL.
- **Passing a `Buffer`.** `image` is a `string`. Encode the buffer as a `data:` URL.
- **Non-object schemas.** The result is spread into an object with `tokenUsage`. Use `z.object(...)` and do not name a field `tokenUsage`.
- **Expecting `temperature` to apply on GPT-5.** It is forced to `1` when the serving link's model contains `gpt-5`.
- **Retrying after a `ContentModerationError`.** The service stops at once and does not try the next link. The same image will be refused again.
- **Expecting automatic billing.** Nothing is recorded until you call `recordTokenUsage()`.
- **Pricing with `useVisionCosts: true` when admin `vision` connections exist.** The record then shows the `.env` rates and model. Use `tokenUsage.servedBy`.


## ImageLLMService — generating images

### 1. What it is for

`ImageLLMService` turns a text prompt into **one** image. It does generation only. To analyse an existing image, use `VisionLLMService`.

It does not use LangChain. It calls the provider over plain `fetch`, and it speaks two wire protocols. The provider of the connection that serves the call picks the protocol (image.llm.service.ts:180):

- **Venice** (`provider: "venice"`): Venice's own `POST {url}/image/generate`.
- **Every other provider**: the OpenRouter-style chat-completions contract (`POST {url}/chat/completions` with `modalities`). For models that refuse chat-completions, it falls back to the dedicated `POST {url}/images` endpoint (see section 6).

### 2. Configuration

Image generation has its **own** configuration. It never falls back to the `AI_*` chat settings. With no image connection configured, `generate()` throws (image.llm.service.ts:614).

#### Which connection serves a call (fallback order)

`generate()` asks `ModelService.getCandidatesForType("image")` for an ordered chain:

1. **Admin AI connections of type `"image"` for the current request's company**, if that company has any. The company comes from CLS `companyId`.
2. Otherwise, **global admin AI connections of type `"image"`**. These have no company.
3. **The `IMAGE_*` `.env` block**, which is always added as the last link.

Inside a chain, connections are sorted by `position`, and connections with `enabled === false` are skipped. The resolver keeps an in-memory snapshot of the connections and rebuilds it at boot, every 60 s, and right after an admin write in the same process.

A link needs a `model` and a `url`; the service skips every link without them. An empty `IMAGE_*` block therefore removes itself from the chain.

The call walks the chain through the [shared runner](#shared-failure-rules). A connection that failed retryable or broken is "cooling" for `AI_CONNECTION_COOLDOWN_MINUTES` (default 5). Cooling links are left out of later chains, unless every usable link is cooling. In that case the full chain is used.

#### `.env` variables

| Variable | Used by | Meaning |
|---|---|---|
| `IMAGE_PROVIDER` | all | `venice` selects the Venice protocol. Any other value selects the chat-completions / `/images` protocol. |
| `IMAGE_MODEL` | all | Model id. Required: without it the env link is skipped. |
| `IMAGE_URL` | all | API **base** URL, e.g. `https://openrouter.ai/api/v1` or `https://api.venice.ai/api/v1`. Required: without it the env link is skipped. The service adds `/chat/completions`, `/images` or `/image/generate`, unless the URL already ends with that path. |
| `IMAGE_API_KEY` | all | Sent as `Authorization: Bearer …`. If it is empty, no `Authorization` header is sent. |
| `IMAGE_INPUT_COST_PER_1M_TOKENS` | pricing | Fallback rate for prompt tokens. |
| `IMAGE_OUTPUT_COST_PER_1M_TOKENS` | pricing | Fallback rate for output (image) tokens. |
| `IMAGE_COST_PER_IMAGE` | Venice pricing | Flat price of one image. Only the Venice branch reads it. |
| `IMAGE_NEGATIVE_PROMPT` | Venice | Default `negative_prompt`. |
| `IMAGE_WIDTH`, `IMAGE_HEIGHT` | Venice | Default pixel size. |
| `IMAGE_STEPS` | Venice | Default `steps`. |
| `IMAGE_CFG_SCALE` | Venice | Default `cfg_scale`. |
| `IMAGE_SAFE_MODE` | Venice | Can be unset, `"true"`, or any other value (which means `false`). When unset, nothing is sent and Venice applies its own default. |
| `IMAGE_HIDE_WATERMARK` | Venice | Same three states as `IMAGE_SAFE_MODE`. |
| `IMAGE_FORMAT` | Venice | `png`, `jpeg` or `webp`. When unset, Venice returns `webp`. |
| `IMAGE_REGION`, `IMAGE_INSTANCE`, `IMAGE_API_VERSION`, `IMAGE_GOOGLE_CREDENTIALS_BASE64` | none | These exist in the config schema for parity with other blocks. The config interface says the current engine "does not read them yet" (config.ai.interface.ts:347). |
| `AI_CONNECTION_COOLDOWN_MINUTES` | all AI types | How long a failing connection is skipped (default 5). |

For Venice settings, an unset variable is left out of the request, so Venice's server default applies. Numeric variables that do not parse are treated as unset.

#### Admin AI connection (type `"image"`)

The provider registry (`ai-provider.registry.ts`) allows three providers for the `image` type:

| Provider | Fields |
|---|---|
| `openrouter` | `model` (required), `apiKey` (required), `url` (default `https://openrouter.ai/api/v1`) |
| `venice` | `model` (required), `apiKey` (required), `url` (default `https://api.venice.ai/api/v1`), `negativePrompt`, `width`, `height`, `steps`, `cfgScale`, `safeMode`, `hideWatermark`, `imageFormat` (`png` / `jpeg` / `webp`) |
| `custom` | `model` (required), `url` (required), `apiKey` (optional). For any OpenAI-compatible endpoint that supports image output. |

Every image provider also accepts these cost fields: `inputCostPer1MTokens`, `outputCostPer1MTokens`, `costPerImage`.

The registry leaves `safeMode` **unset** by default on purpose. Venice's own default is `true`, which blurs adult content. An unset flag is not sent.

In the `.env` block, `IMAGE_PROVIDER` is not checked against this list. Any non-`venice` value goes down the OpenAI-compatible path.

### 3. How to inject it

`ImageLLMService` is provided and exported by `LLMModule`. `LLMModule` is `@Global()` and is part of the library's core module, so you can inject it directly. You can also import `LLMModule` explicitly to make the dependency visible.

```ts
import { Injectable } from "@nestjs/common";
import { ImageLLMService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class CoverArtService {
  constructor(private readonly imageLlmService: ImageLLMService) {}
}
```

### 4. Parameters

There is one public method: `generate(params): Promise<ImageGenerationResult>`.

The parameter type (`ImageGenerationParams`) is **not exported**. Pass an object literal, or use `Parameters<ImageLLMService["generate"]>[0]`.

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `prompt` | `string` | yes | — | The full image prompt. Sent as the user message on chat-completions, and as the top-level `prompt` on `/images` and on Venice. |
| `aspectRatio` | `string` (e.g. `"1:1"`, `"16:9"`) | no | provider default (not sent) | Chat-completions: sent as `image_config.aspect_ratio`. `/images`: sent as top-level `aspect_ratio`. Venice: sent as `aspect_ratio` **only when neither width nor height is set** (by the call or by the connection). |
| `negativePrompt` | `string` | no | connection's `negativePrompt` | Venice only. Overrides the connection default. Ignored by other providers. |
| `width` | `number` | no | connection's `width` | Venice only. Overrides the connection default. |
| `height` | `number` | no | connection's `height` | Venice only. Overrides the connection default. |
| `seed` | `number` | no | not sent (Venice picks one) | Venice only. Use it for reproducible output. |

`steps`, `cfgScale`, `safeMode`, `hideWatermark` and `imageFormat` cannot be set per call. They come from the connection only.

### 5. What it returns

`ImageGenerationResult` (exported):

| Field | Type | Meaning |
|---|---|---|
| `imageBase64` | `string` | A **full data URL**, e.g. `data:image/png;base64,iVBOR…`. It is not raw base64 and not a remote URL. |
| `mimeType` | `string` | MIME type taken from the data URL, e.g. `image/png`. |
| `tokenUsage` | `{ input: number; output: number }` | Prompt and completion tokens reported by the provider, or `0` when not reported. Always `{ 0, 0 }` for Venice. |
| `cost` | `number \| undefined` | The charge for this request (see section 7). |
| `rates` | `TokenUsageRatesInterface \| undefined` | `inputCostPer1MTokens` / `outputCostPer1MTokens` of the connection that **served** the call. `undefined` when that connection declares neither rate. Price with this. |
| `servedBy` | `AiServedBy \| undefined` | The connection that produced the image: `connectionId`, `provider`, `model` and its rates (see [`servedBy`](#servedby)). Optional in the type so existing test doubles compile; the library always sets it. Use it to label the usage record. |

Where the MIME type comes from:

- **Chat-completions**: the image must arrive as a `data:<mime>;base64,` URL at `choices[0].message.images[0].image_url.url`. A remote `https://` URL instead counts as unusable output (section 6).
- **`/images`**: the service builds the data URL from `data[0].b64_json` and `data[0].media_type`. When `media_type` is missing it defaults to `image/png`.
- **Venice**: the service builds the data URL from `images[0]` and the requested `format`. When no format is set it defaults to `webp`.

Only the first image of a response is used.

To get a `Buffer`:

```ts
const base64 = result.imageBase64.slice(result.imageBase64.indexOf(",") + 1);
const buffer = Buffer.from(base64, "base64");
```

### 6. Errors and retries

**Errors thrown**

| Situation | Error |
|---|---|
| No usable image connection (no admin connection, and no `IMAGE_MODEL` + `IMAGE_URL`) | `Error("Image generation is not configured: …")` |
| Every attempt failed, and the last one had an HTTP status | `Error("HTTP <status> — <detail>")` |
| Every attempt failed, and the last one had no status (timeout, network error, no usable image) | `Error("Image generation failed — <detail>")` |
| Venice sets header `x-venice-is-content-violation: true` | `ContentModerationError` |
| Response has no image and its text contains `SAFETY`, `blocked`, `content policy` or `HARM_CATEGORY` | `ContentModerationError` |

The detail is capped at 500 characters, without URL query strings. The runner's `AiCallError` is attached as `cause`.

`ContentModerationError` is exported from the library (it is defined in `vision.llm.service.ts`). Catch it with `instanceof`. It ends the call at once: the next link is not tried.

If Venice sets `x-venice-is-blurred: true`, the call still succeeds and returns the blurred image. The service only logs a warning.

**Retry and failover**

The call follows the [shared failure rules](#shared-failure-rules):

- 120 s timeout per attempt. A timed-out link is cooled down.
- At most 5 attempts. Same-link retries wait 1 s, 2 s, 4 s, then 8 s, plus 0–500 ms of jitter.
- Any failure moves to the next link: rate limits, 5xx, timeouts, auth errors and other 4xx alike. On the last link only retryable failures are retried.
- Links that failed retryable or broken cool down.
- A 2xx with no usable image (no image, or a chat-completions image that is not a data URL) is unusable output. It is retried like a retryable failure, and the link is not cooled.

**Wire-format fallback (non-Venice only)**

The first call to a model tries chat-completions with `modalities: ["image","text"]`. On specific OpenRouter 404 refusals it steps forward:

- A refusal containing "support the requested output modalities" switches to `modalities: ["image"]`.
- A refusal containing "cannot be used with the chat/completions endpoint" switches to `POST {url}/images`.

The format that works is remembered for each URL and model in an in-memory map. Only the first call to a model in each process pays for the refused requests. This negotiation happens inside one attempt: the format refusals are not failures, do not cool the link, and only the final response is classified.

### 7. Cost and token usage recording

`ImageLLMService` **does not record anything**. The caller records usage, normally with `TokenUsageService.recordTokenUsage`:

```ts
if (result.servedBy?.connectionId !== "mock") {
  await this.tokenUsageService.recordTokenUsage({
    tokens: { input: result.tokenUsage.input, output: result.tokenUsage.output },
    type: "image-generation",          // your own usage-type string
    relationshipId: entityId,
    relationshipType: "Article",       // label of the node the cost belongs to
    costOverride: result.cost,         // provider charge or flat per-image price
    rates: result.rates,               // fallback pricing of the serving connection
    model: result.servedBy?.model,     // label the record with the connection that answered
    provider: result.servedBy?.provider,
  });
}
```

Skip the record under `MOCK_AI` (`servedBy.connectionId === "mock"`).

How `result.cost` is filled:

- **OpenRouter-style (chat-completions and `/images`)**: `usage.cost` from the response, when it is a finite number. Otherwise `undefined`. The code comments prefer this over token pricing because image models bill output image tokens at a different rate than text tokens, and both arrive together in `completion_tokens`.
- **Venice**: the connection's `costPerImage` (`IMAGE_COST_PER_IMAGE`), when it is a finite number. Otherwise `undefined`. Venice returns no usage data, so its tokens are always 0.

`recordTokenUsage` uses `costOverride` when it is defined. Otherwise it computes `input × inputRate + output × outputRate` from `rates`. Rates missing from `rates` fall back to the default config tier's rates, not the `IMAGE_*` ones. So a Venice connection with no `costPerImage` and no rates is recorded as free, or priced from zero tokens.

**Currency.** The `cost` comment says "USD credits" (OpenRouter `usage.cost`), but `recordTokenUsage` documents `costOverride` and rates as euros. The library records the values as they arrive and does not convert between them.

### 8. MOCK_AI behaviour

With `MOCK_AI` on, `generate()` returns a fixed 1×1 transparent PNG as `imageBase64` (a full data URL), `mimeType` `"image/png"`, `tokenUsage { input: 0, output: 0 }`, `cost` 0, `rates` undefined and `servedBy` `MOCK_SERVED_BY`. No chain is resolved and no provider is called.

### 9. Examples

**Example A: generate an image and store it as a file**

```ts
import { Injectable, UnprocessableEntityException } from "@nestjs/common";
import {
  ContentModerationError,
  ImageLLMService,
  TokenUsageService,
} from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class ProductImageService {
  constructor(
    private readonly imageLlmService: ImageLLMService,
    private readonly tokenUsageService: TokenUsageService,
  ) {}

  async createHeroImage(params: { productId: string; description: string }): Promise<Buffer> {
    let result;
    try {
      result = await this.imageLlmService.generate({
        prompt: `Studio product photo, white background: ${params.description}`,
        aspectRatio: "16:9",
      });
    } catch (error) {
      if (error instanceof ContentModerationError) {
        throw new UnprocessableEntityException("The image request was refused by content moderation.");
      }
      throw error;
    }

    if (result.servedBy?.connectionId !== "mock") {
      await this.tokenUsageService.recordTokenUsage({
        tokens: { input: result.tokenUsage.input, output: result.tokenUsage.output },
        type: "image-generation",
        relationshipId: params.productId,
        relationshipType: "Product",
        costOverride: result.cost,
        rates: result.rates,
        model: result.servedBy?.model,
        provider: result.servedBy?.provider,
      });
    }

    const base64 = result.imageBase64.slice(result.imageBase64.indexOf(",") + 1);
    return Buffer.from(base64, "base64"); // MIME type: result.mimeType
  }
}
```

**Example B: Venice with per-call dimensions and a fixed seed**

The `.env` below sets up Venice. An admin AI connection of type `image` with provider `venice` works the same way.

```dotenv
IMAGE_PROVIDER=venice
IMAGE_MODEL=<venice-model-id>
IMAGE_URL=https://api.venice.ai/api/v1
IMAGE_API_KEY=<key>
IMAGE_FORMAT=png
IMAGE_COST_PER_IMAGE=0.01
```

```ts
import { Injectable } from "@nestjs/common";
import { ImageLLMService, ImageGenerationResult } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class AvatarService {
  constructor(private readonly imageLlmService: ImageLLMService) {}

  /** Same seed + same prompt + same model → reproducible avatar on Venice. */
  async avatar(name: string, seed: number): Promise<ImageGenerationResult> {
    return this.imageLlmService.generate({
      prompt: `Flat illustrated portrait avatar of ${name}, soft colours`,
      negativePrompt: "text, watermark, extra fingers",
      width: 512,
      height: 512, // explicit size: any aspectRatio would NOT be sent to Venice
      seed,
    });
    // result.imageBase64 === "data:image/png;base64,…", result.cost === 0.01, tokenUsage === { 0, 0 }
  }
}
```

On a non-Venice connection the same call still works, but `negativePrompt`, `width`, `height` and `seed` are silently ignored.

### 10. Common mistakes

- **Expecting the `AI_*` chat config to cover images.** It does not. Without an `image` connection or `IMAGE_MODEL` plus `IMAGE_URL`, `generate()` throws.
- **Setting only `IMAGE_PROVIDER` and `IMAGE_API_KEY`.** An env link with no model or no URL is dropped, so the service reports "not configured".
- **Treating `imageBase64` as raw base64.** It is a full data URL. Strip everything up to the first `,` before you decode it.
- **Passing `aspectRatio` together with a Venice `width`/`height`.** Explicit dimensions win, and the ratio is not sent. This also applies when the dimensions come from the connection defaults.
- **Expecting `negativePrompt`, `width`, `height` or `seed` to affect OpenRouter or custom providers.** They are Venice-only and are ignored elsewhere.
- **Pointing a chat-completions provider at a model that returns a hosted image URL.** Only base64 data URLs are accepted. Every attempt on that link fails as unusable output.
- **Forgetting to record usage.** The service records no token usage or cost. Pass `result.cost` as `costOverride`, `result.rates` as `rates`, and `result.servedBy` model and provider as labels.
- **Venice without `costPerImage`.** Venice reports no usage, so the generation is recorded as free.
- **Retrying after a `ContentModerationError`.** The service stops at once and does not try the next link. The same prompt will be refused again.


## AudioLLMService — audio and transcription

### 1. What it is for

`AudioLLMService` turns an audio file on local disk into text. It has two public methods:

- `call()` transcribes one file. It re-encodes the file with ffmpeg, then sends it to one of two engines, picked by the `directUrl` of the connection that serves the attempt (`AUDIO_DIRECT_URL` for the `.env` link):
  - **chat engine** (`directUrl` unset): a multimodal chat model receives the audio as an `input_audio` content part plus your prompt as the system message.
  - **direct engine** (`directUrl` set): the audio is POSTed to an OpenAI-style `/audio/transcriptions` endpoint (OpenAI, Groq, OpenRouter, self-hosted Whisper, and so on).
- `diarize()` transcribes one file **with speaker labels and timestamps** through a separate diarization tier. Direct JSON endpoint only; no chat-model diarization; no transcode.

The library also has a second, older transcription path: `ModelService.transcribeAudio()` / `ModelService.getTranscriber()`, driven by `TRANSCRIBER_*`. See "The separate transcriber path" at the end of this section.

### 2. Configuration

#### 2.1 The transcription tier (`ai.audio`, used by `call()`)

Built by `buildAudioTier("")` in `config/base.config.ts`. Each field reads `AUDIO_<KEY>` first and falls back to `AI_<KEY>` **only where the table says so**.

| Variable | Falls back to | Meaning |
|---|---|---|
| `AUDIO_PROVIDER` | `AI_PROVIDER` | Provider name for the chat engine (openrouter, vertex, azure, requesty, llamacpp, ...). Also stamped on usage records. |
| `AUDIO_API_KEY` | `AI_API_KEY` | API key. On the direct engine it is sent as `Authorization: Bearer <key>`. |
| `AUDIO_MODEL` | `AI_MODEL` | Model id. Chat engine: must accept `input_audio` parts. Direct engine: sent as `model`. |
| `AUDIO_URL` | `AI_URL` | Base URL for the chat engine. Not used by the direct engine. |
| `AUDIO_REGION`, `AUDIO_SECRET`, `AUDIO_INSTANCE`, `AUDIO_API_VERSION`, `AUDIO_GOOGLE_CREDENTIALS_BASE64` | `AI_*` | Provider-specific chat-engine settings, same meaning as for the chat tiers. |
| `AUDIO_INPUT_COST_PER_1M_TOKENS`, `AUDIO_OUTPUT_COST_PER_1M_TOKENS` | `AI_*` | Token rates for billing (default 0). |
| `AUDIO_COST_PER_MINUTE` | none | Per-minute rate, the last-resort billing clock (default 0). |
| `AUDIO_DIRECT_URL` | none | Full URL of an `/audio/transcriptions` endpoint. **Set = direct engine, unset = chat engine.** |
| `AUDIO_DIRECT_FORMAT` | none | `multipart` (default when unset) or `json`. Direct engine only. |
| `AUDIO_DIRECT_PROVIDER` | none | JSON direct format only: pins one upstream provider, sent as `provider: { order: [<value>], allow_fallbacks: false }`. |
| `AUDIO_LANGUAGE` | none | ISO-639-1 hint. Sent only by the multipart direct engine. Ignored by the chat engine and the JSON direct engine. |
| `AUDIO_REQUEST_TIMEOUT_MS` | none | Timeout of one attempt, for `call()` (both engines) and `diarize()`. Default `600000` (10 minutes). |

What each engine sends:

| Engine | Audio on the wire | Prompt | `language` | `temperature` |
|---|---|---|---|---|
| chat | 16 kHz mono MP3, base64, `input_audio` part | System message, verbatim | not sent | passed to the chat model (default 0.1) |
| direct, `multipart` | 16 kHz mono MP3 as `file` (`audio.mp3`), `response_format=json` | Sent as the `prompt` form field | sent if `AUDIO_LANGUAGE` set | sent (default 0.1) |
| direct, `json` | 16 kHz mono **WAV**, base64 `input_audio` | **not sent** | **not sent** | **not sent** |

The JSON body is kept minimal on purpose: the code comment says optional fields get forwarded to the upstream provider and some providers reject them with a 400 (`audio.llm.service.ts:1009`). The multipart prompt is vocabulary biasing, not an instruction; the code notes the upstream API typically truncates it at about 224 tokens.

#### 2.2 The diarization tier (`ai.audioDiarize`, used by `diarize()`)

Built by `buildAudioTier("_DIARIZE")`. Every variable above has a `_DIARIZE` twin (`AUDIO_MODEL_DIARIZE`, `AUDIO_DIRECT_URL_DIARIZE`, ...). Inheritance:

- A `_DIARIZE` field that is unset inherits the base audio value (and, for the fields that allow it, `AI_*`).
- **Standalone rule:** if `AUDIO_PROVIDER_DIARIZE` is set and differs from the base audio provider, nothing inherits. Every field must be set with `_DIARIZE`.
- `AUDIO_REGION_DIARIZE` and `AUDIO_LANGUAGE_DIARIZE` never inherit. The code comment explains the language one: a diarizer given a language hint on mixed-language audio returned every timestamp at zero.
- Extra variable `AUDIO_PROVIDER_OPTIONS_DIARIZE`: a JSON object sent as `provider: { options: <object> }` in the request, for example `{"azure":{"diarization":{"enabled":true}}}`. Invalid JSON or a non-object **fails boot** with an error naming the variable.

`diarize()` always sends a JSON body (`model`, base64 `input_audio`, `response_format: "verbose_json"`, `timestamp_granularities: ["segment", "word"]`, plus `language` and `provider.options` when set). It ignores `AUDIO_DIRECT_FORMAT_DIARIZE` and `AUDIO_DIRECT_PROVIDER_DIARIZE`.

#### 2.3 Admin AI connections and which connection serves a call

The admin AI connection registry has an `audio` connection type (`ai-provider.registry.ts:359`). It accepts the chat providers plus `costPerMinute`, `directUrl`, `language`, `directFormat` (`multipart` | `json`) and `directProvider`. There is no `audioDiarize` connection type.

`call()` walks the `audio` chain through the [shared runner](#shared-failure-rules). Chain order: the current company's `audio` connections if it has any, else the global ones, then the `.env` block last.

- **Which links are used.** A chat link (`directUrl` unset) needs a `provider` and a `model`. A direct link needs only a `model`, so a direct setup with no key or no provider keeps working.
- **Every setting comes from the serving link:** `directUrl` (and so the engine), `directFormat`, `directProvider`, `language`, `apiKey`, `model` and the three rates. For the `.env` link these are the `AUDIO_*` values above, so an `.env`-only setup sends the same request as before.
- **The chat engine** builds its model for exactly the serving link.
- **Failing links** move the call to the next link and cool down, except on a timeout (section 6).
- `diarize()` reads `config.ai.audioDiarize` only. Admin connections do not affect it. It runs on that one link, with connection id `env:audioDiarize`.

### 3. How to inject it

`AudioLLMService` is provided and exported by the global `LLMModule`, which `CoreModule` imports. Import it from the package root and inject it:

```typescript
import { Injectable } from "@nestjs/common";
import { AudioLLMService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class VoiceNoteService {
  constructor(private readonly audioLLMService: AudioLLMService) {}
}
```

Runtime requirement: `ffmpeg` must be on the `PATH` of the process that calls `call()` (it is spawned as `ffmpeg`). `diarize()` does not use ffmpeg.

### 4. Parameters

#### `call(params: AudioCallParams): Promise<TranscriptionResult>`

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `audioPath` | `string` | yes | | Path to a local audio file. Any format ffmpeg can decode. It is re-encoded to 16 kHz mono: MP3 at 64 kbit/s (chat engine and multipart direct) or PCM s16le WAV (JSON direct). Each format is made at most once per call, the first time a link needs it. The source file is not changed; every temp copy is deleted after the call. |
| `prompt` | `string` | yes | | Chat engine: the system prompt, verbatim. Multipart direct: the `prompt` form field (vocabulary hint, not an instruction). JSON direct: not sent. Pass `""` if you have nothing; the field is not optional. |
| `temperature` | `number` | no | `0.1` | Chat engine and multipart direct only. |
| `transcode` | `{ highpassHz?: number; trimSilence?: boolean; silenceThresholdDb?: number }` | no | plain resample | Optional cleanup in the same ffmpeg pass. `highpassHz`: high-pass cutoff in Hz, `<= 0` or omitted disables it (the code suggests about 80–100 for speech). `trimSilence`: trims leading and trailing silence. `silenceThresholdDb`: silence floor for the trim, default `-50`. The type also has `outputFormat`, but `call()` always overwrites it to suit the serving link's engine. |
| `tokenUsageType` | `string` | no | `"transcription"` | Category written on the usage record. Free-form. |
| `relationshipId` | `string` | no | | Id of the node the cost is attributed to. Without both this and `relationshipType`, no usage record is written. |
| `relationshipType` | `string` | no | | Neo4j **node label** of that node (the default repository interpolates it into `MATCH (relEntity:<label> {id: ...})`). A JSON:API type name such as `"orders"` will match nothing. |
| `usageId` | `string` | no | random UUID | Stable id for the usage record. A second call with the same id writes no second record and charges nothing. |

#### `diarize(params: DiarizeCallParams): Promise<DiarizationResult>`

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `audioPath` | `string` | yes | | Path to a local file, sent **as is**, base64. The `format` field is `"wav"` when the path ends in `.wav` (case-insensitive), otherwise `"mp3"`. No transcode: the code expects you to have produced a 16 kHz mono MP3 (or WAV) already, sized under the provider's payload limit. |
| `tokenUsageType` | `string` | no | `"transcription"` | As for `call()`. |
| `relationshipId` | `string` | no | | As for `call()`. |
| `relationshipType` | `string` | no | | As for `call()`. |
| `usageId` | `string` | no | random UUID | As for `call()`. |

There is no `prompt`, `temperature` or `transcode` on `diarize()`.

### 5. What it returns

`TranscriptionResult` (from `call()`):

| Field | Type | Meaning |
|---|---|---|
| `text` | `string` | The transcript. `""` if the engine returned no text. Chat engine: array content parts are joined. |
| `tokenUsage` | `{ input: number; output: number }` | Tokens the engine reported; `{0, 0}` when it reported none (common on direct endpoints with duration-priced models). |
| `audioSeconds` | `number` | Duration of the transcoded audio, parsed from ffmpeg's output. |
| `providerCost` | `number?` | The price the provider reported (`usage.cost`, OpenRouter does this). Absent otherwise. In the provider's currency, not converted. |
| `providerSeconds` | `number?` | Duration the provider reported (`usage.seconds`). Absent otherwise. Direct engine only. |

`DiarizationResult` (from `diarize()`) has all of the above plus:

| Field | Type | Meaning |
|---|---|---|
| `segments` | `{ start: number; end: number; text: string; speaker: number }[]` | Times in seconds from the start of the file sent. `speaker` is the provider's index **within this request**; `-1` when the provider sent none. Malformed entries (non-numeric or negative times, `end < start`) are dropped. |
| `language` | `string?` | Present when the provider returned one. |

For `diarize()`, `audioSeconds` is the response's `duration`, else `usage.seconds`, else `0`. It is not measured locally.

Span repair: if half or more of the segments have zero length, the service rebuilds spans from the word timestamps (`spansFromWords`). If there are no words to rebuild from, the zero spans are returned as they are and a warning is logged. Check the spans yourself if you need them.

### 6. Errors and retries

Both methods follow the [shared failure rules](#shared-failure-rules):

| | `call()` | `diarize()` |
|---|---|---|
| Timeout per attempt | `AUDIO_REQUEST_TIMEOUT_MS` (default 10 minutes), both engines | `AUDIO_REQUEST_TIMEOUT_MS` |
| Attempts | 3, same-link retries after 1 s and 2 s (+ jitter). Worst case about 30 minutes. | 3, same delays |
| On a timeout | retried; the link is not cooled | the call ends (one link, no retry) |
| Other failures | next link; links that failed retryable or broken cool down | retried on the same link when retryable |

Errors:

- No usable link: `call()` and `diarize()` throw their "not configured" messages, before any request. `diarize()` checks that its tier has a `directUrl` ("diarization needs AUDIO_DIRECT_URL (or AUDIO_DIRECT_URL_DIARIZE)") and a `model` ("diarization needs AUDIO_MODEL_DIARIZE"). `model` inherits from `AUDIO_MODEL`/`AI_MODEL` unless the tier is standalone, so in practice the second fires only when nothing is set.
- Every attempt failed: `Error("Audio LLM service error: <detail>")`. The detail is capped at 500 characters, without URL query strings. The runner's `AiCallError` is attached as `cause`.
- ffmpeg runs inside the attempt and counts against its timeout; it is killed when the attempt is aborted. An ffmpeg failure (non-zero exit, missing binary, no `Duration` line) ends the call at once. The next link is not tried, because another provider cannot fix a local fault.
- A 2xx response with a non-JSON body from the direct engine does not throw: `text` comes back `""`.
- Every temp transcode file is deleted in a `finally` block; a failed delete only logs a warning.
- Each attempt is written to the LLM call dumper (`LLMCallDumper`) with node name `audio_transcription` or `audio_diarization`, stamped with the link it called, when dumping is enabled.

### 7. Cost and usage recording

A usage record is written only when **all** of these hold:

1. `relationshipId` and `relationshipType` are both passed.
2. A recorder exists: the app's `TOKEN_USAGE_RECORDER` provider if bound, else the library's `TokenUsageService`. Both are optional dependencies; with neither, nothing is recorded.
3. There is something to bill by (see the clocks below).

The cost comes from **one** of three clocks, in this order, never combined:

| Clock | Used when | Cost |
|---|---|---|
| provider cost | the response reported `usage.cost > 0` | that number |
| tokens | no provider cost, input + output tokens > 0 | `(in × INPUT_COST_PER_1M + out × OUTPUT_COST_PER_1M) / 1,000,000` |
| duration | neither of the above, `COST_PER_MINUTE > 0` and seconds > 0 | `seconds / 60 × COST_PER_MINUTE` |

- Seconds for the duration clock: the provider's `usage.seconds` if reported, else the measured duration (ffmpeg for `call()`, the response `duration` for `diarize()`).
- Rates come from the link that served the call. For `call()` that is the admin `audio` connection or the `.env` `AUDIO_*` block; for `diarize()` it is always the `.env` diarize tier.
- If no clock applies, **no record is written**. On the direct engine the service then logs a warning starting `audio-billing: TRANSCRIPTION USAGE IS NOT BEING BILLED` that names the connection, once per process per connection. Set a cost per minute on that connection (`AUDIO_COST_PER_MINUTE` for `.env`) to close that gap.
- Records are written with `applyMinimum: false`, so the per-record minimum credit floor does not apply (transcription is billed per short clip, and the floor would multiply the real cost).
- The record carries the serving link's `model` and `provider` (the `.env` diarize labels for `diarize()`), and the log line `audio-billing: clock=<provider-cost|tokens|duration> cost=...` names the clock used.
- A failed call writes no usage record: it is not billed.
- A failure to write the record is logged as a warning and does not fail the transcription.

### 8. MOCK_AI

With `MOCK_AI=true`, neither method runs ffmpeg, calls a provider or writes a usage record:

- `call()` returns text `"mock transcription"`, `audioSeconds` 0 and zero usage.
- `diarize()` returns one segment, speaker `0`, from 0 to 1 s, text `"mock transcription"`, with result `text` `"mock transcription"` and zero usage. The "diarization not configured" check is skipped under mock, so the method works with no diarize tier set.

### 9. Examples

**Example 1: transcribe a voice note in a queue job, billed to the owning node**

```typescript
import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Job } from "bullmq";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AudioLLMService } from "@carlonicora/nestjs-neo4jsonapi";

interface TranscribeVoiceNoteJob {
  voiceNoteId: string;
  projectId: string;
  audio: string; // base64 of the uploaded file (any format ffmpeg reads)
}

@Processor("voice-notes")
export class TranscribeVoiceNoteProcessor extends WorkerHost {
  constructor(private readonly audioLLMService: AudioLLMService) {
    super();
  }

  async process(job: Job<TranscribeVoiceNoteJob>): Promise<string> {
    const localPath = join(tmpdir(), `${job.data.voiceNoteId}.webm`);
    await writeFile(localPath, Buffer.from(job.data.audio, "base64"));

    try {
      const result = await this.audioLLMService.call({
        audioPath: localPath,
        // Chat engine: the system prompt. Multipart direct: a vocabulary hint.
        // JSON direct: not sent.
        prompt: "Transcribe the speech verbatim. Return only the transcript, no commentary.",
        temperature: 0,
        transcode: { highpassHz: 85, trimSilence: true },
        tokenUsageType: "voice-note-transcription",
        relationshipId: job.data.projectId,
        relationshipType: "Project", // Neo4j label, not a JSON:API type
        // Stable across redeliveries of this job, so it is billed once.
        usageId: `transcribe:${job.id}`,
      });
      return result.text;
    } finally {
      await unlink(localPath).catch(() => undefined);
    }
    // Errors propagate as "Audio LLM service error: ..." and BullMQ retries the job.
  }
}
```

**Example 2: diarize a meeting recording**

`.env` for an OpenRouter-style diarizing endpoint on its own provider (standalone, so nothing inherits from `AUDIO_*`):

```bash
AUDIO_PROVIDER_DIARIZE=openrouter-diarize
AUDIO_API_KEY_DIARIZE=sk-...
AUDIO_MODEL_DIARIZE=vendor/diarizing-stt-model
AUDIO_DIRECT_URL_DIARIZE=https://example-stt.test/api/v1/audio/transcriptions
AUDIO_PROVIDER_OPTIONS_DIARIZE={"azure":{"diarization":{"enabled":true}}}
AUDIO_COST_PER_MINUTE_DIARIZE=0.006
```

```typescript
import { Injectable } from "@nestjs/common";
import { AudioLLMService, DiarizedSegment } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class MeetingTranscriptService {
  constructor(private readonly audioLLMService: AudioLLMService) {}

  /**
   * `mp3Path` must already be a 16 kHz mono MP3 (or .wav) small enough for the
   * provider: diarize() sends the file as is.
   */
  async diarizeChunk(params: {
    mp3Path: string;
    meetingId: string;
    chunkIndex: number;
    offsetSeconds: number;
  }): Promise<DiarizedSegment[]> {
    const result = await this.audioLLMService.diarize({
      audioPath: params.mp3Path,
      tokenUsageType: "diarization",
      relationshipId: params.meetingId,
      relationshipType: "Meeting",
      usageId: `diarize:${params.meetingId}:${params.chunkIndex}`,
    });

    // Spans can still be all zero when the provider sent no word timestamps.
    const placed = result.segments.filter((s) => s.end > s.start);
    if (result.segments.length > 0 && placed.length * 2 < result.segments.length) {
      throw new Error(`Chunk ${params.chunkIndex} came back without timestamps`);
    }

    // Speaker numbers are per request: chunk 2's speaker 0 is not necessarily
    // chunk 1's speaker 0. Shift times onto the full recording's timeline.
    return result.segments.map((s) => ({
      ...s,
      start: s.start + params.offsetSeconds,
      end: s.end + params.offsetSeconds,
    }));
  }
}
```

### 10. Common mistakes

- **Expecting the prompt to steer a direct engine.** On the JSON direct format it is not sent at all; on multipart it is a short vocabulary hint, not an instruction. When the chain mixes chat and direct links, the same prompt can reach either engine, so write it to work as both.
- **Setting a language with the JSON direct format** or with the chat engine. It is sent only by the multipart direct engine.
- **Passing only one of `relationshipId` / `relationshipType`.** Both are required or nothing is billed. `relationshipType` must be a Neo4j label.
- **Not setting `AUDIO_COST_PER_MINUTE` on a direct endpoint that reports no usage** (for example a self-hosted Whisper). Every call then records nothing and the service warns once per process for that connection.
- **Reusing `usageId` across different work.** The second record with the same id is silently skipped, so the second piece of work is never billed. Use it only to make a retry of the same work idempotent.
- **Passing a large or unusual file to `diarize()`.** It is not transcoded; any extension other than `.wav` is labelled `mp3` in the request.
- **Expecting an admin `audio` connection to drive diarization.** There is no diarization connection type; `diarize()` reads only `AUDIO_*_DIARIZE` (2.3).
- **Invalid `AUDIO_PROVIDER_OPTIONS_DIARIZE`.** Must be a JSON object; anything else stops the app at boot.
- **Running `call()` where ffmpeg is not installed.** Every call fails at once.
- **Long recordings under a short `AUDIO_REQUEST_TIMEOUT_MS`.** A timed-out `call()` is tried up to 3 times, so a file that never fits the timeout costs three full waits. A timed-out `diarize()` fails at once.

### The separate transcriber path (`ModelService.transcribeAudio`)

`ModelService` has its own SDK-based transcription, unrelated to `AudioLLMService`:

- `transcribeAudio({ filePath, prompt, language? })` calls `audio.transcriptions.create` from the `openai` SDK with `file`, `model`, `prompt` and `response_format: "json"`, and returns the SDK response as `unknown`. `language` is sent when you give it.
- It uses the first healthy `transcriber` link and never walks the chain or retries.
- With `MOCK_AI` on it returns `{ text: "mock transcription" }` and calls nothing.
- `getTranscriber()` returns the raw `OpenAI` or `AzureOpenAI` client. Any other provider throws `Unsupported transcriber provider: <name>`.
- Configuration: `TRANSCRIBER_PROVIDER` (`openai` | `azure`), `TRANSCRIBER_API_KEY`, `TRANSCRIBER_MODEL`, `TRANSCRIBER_URL`, `TRANSCRIBER_API_VERSION`. No fallback to `AI_*`. Azure needs all five; OpenAI needs key and model. Admin connection type `transcriber` accepts the same two providers, and here the admin chain **is** used for both the client and the model (`pickCandidate("transcriber")`).

How the two differ:

| | `AudioLLMService.call()` | `ModelService.transcribeAudio()` |
|---|---|---|
| Config | admin `audio` connections, then `AUDIO_*` (falls back to `AI_*`) | admin `transcriber` connections, then `TRANSCRIBER_*` |
| Failover and retries | yes (section 6) | no |
| Engines | any chat model with audio input, or any OpenAI-style HTTP endpoint | OpenAI or Azure OpenAI SDK only |
| ffmpeg transcode | always (except under `MOCK_AI`) | none, file sent as is |
| Diarization | via `diarize()` | no |
| Usage recording | yes, opt-in (section 7) | none in this method |
| Return type | typed `TranscriptionResult` | `unknown` (SDK response) |

No caller of `transcribeAudio()` or `getTranscriber()` exists in the library or the consuming app checked, so prefer `AudioLLMService` for new code.


## EmbedderService — text embeddings

### 1. What it is for

`EmbedderService` turns text into embedding vectors (`number[]`) for Neo4j vector indexes: semantic search, chunk retrieval, similarity between nodes. It has two public methods:

- `vectoriseText` embeds one text (typically a search query).
- `vectoriseTextBatch` embeds many texts in one provider batch (typically ingestion).

On top of the raw provider client it adds:

- connection failover
- a Redis-backed rate limiter
- slicing of inputs that are too long
- optional cost recording

### 2. Configuration

#### `.env` variables

Read in `config/base.config.ts` under `ai.embedder`:

| Variable | Default | Meaning |
|---|---|---|
| `EMBEDDER_PROVIDER` | `""` | `openrouter`, `requesty`, `openai`, `venice`, `azure`, `vertex`. `local` throws `"Local embedder is not supported"`. |
| `EMBEDDER_MODEL` | `""` | Model name. For `azure` it is the **deployment name**. |
| `EMBEDDER_API_KEY` | `""` | Provider key. |
| `EMBEDDER_URL` | `""` | Base URL (`openrouter`, `requesty`, `venice`; Venice falls back to `https://api.venice.ai/api/v1`). |
| `EMBEDDER_INSTANCE` | `""` | Azure instance name. |
| `EMBEDDER_API_VERSION` | `""` | Azure API version. |
| `EMBEDDER_REGION` | `""` | Vertex region or multi-region. |
| `EMBEDDER_GOOGLE_CREDENTIALS_BASE64` | `""` | Vertex service-account JSON, base64. Written to a file, and `GOOGLE_APPLICATION_CREDENTIALS` is set to that file for the whole process. |
| `EMBEDDER_DIMENSIONS` | `0` | Vector size. Used for vector index creation and for MOCK_AI zero vectors. See the warning below. |
| `EMBEDDER_INPUT_COST_PER_1M_TOKENS` | `0` | € per 1M input tokens, for the `.env` link and for admin connections with no rate of their own. A rate of `0` turns usage recording off. |
| `EMBEDDER_TPM_LIMIT` | `1000000` | Provider tokens-per-minute limit. |
| `EMBEDDER_TPM_SAFETY` | `200000` | Headroom subtracted from the TPM limit. |
| `EMBEDDER_MAX_BATCH_TOKENS` | `100000` | Maximum estimated tokens per provider request. Larger batches are split into sequential sub-batches. |
| `EMBEDDER_MAX_CONCURRENT_REQUESTS` | `10` | Maximum in-flight provider requests in this process. |
| `EMBEDDER_MAX_WAIT_MS` | `90000` | Maximum time to wait for rate-limit capacity before failing. |
| `EMBEDDER_MAX_ATTEMPTS` | `3` | Total attempts on a provider 429. |
| `EMBEDDER_CHARS_PER_TOKEN` | `4` | Characters per token, used for the rate-limit estimate. |
| `AI_CONNECTION_COOLDOWN_MINUTES` | `5` | How long a failed DB connection is skipped. |
| `MOCK_AI` | off | See section 8. |

**Warning about `dimensions`:** only the `requesty`, `venice` and `vertex` clients pass `dimensions` to the provider. The `openai`, `openrouter` and `azure` clients do not (`model.service.ts:1174-1245`), so those providers return the model's native size. Set `EMBEDDER_DIMENSIONS` to that size. Nothing checks the length of each returned vector; the size check below compares only configured sizes with the vector indexes.

#### Admin AI connection type: `embedder`

Admins can add DB-backed connections of type `embedder` (`ai-provider.registry.ts:150`). Fields per provider:

| Provider | Required fields | Optional |
|---|---|---|
| `openrouter` | `model`, `dimensions`, `apiKey`, `url` | `inputCostPer1MTokens` |
| `requesty` | `model`, `dimensions`, `apiKey`, `url` | `inputCostPer1MTokens` |
| `openai` | `model`, `dimensions`, `apiKey` | `inputCostPer1MTokens` |
| `venice` | `model`, `dimensions`, `apiKey` | `url` (default above), `inputCostPer1MTokens` |
| `azure` | `model`, `dimensions`, `apiKey`, `instance`, `apiVersion` | `inputCostPer1MTokens` |
| `vertex` | `model`, `dimensions`, `region`, `googleCredentialsBase64` | `inputCostPer1MTokens` |

#### Which connection serves a call (fallback order)

`ModelService.getEmbedder()` builds the chain with `AiConnectionResolverService.resolve("embedder")`:

1. The company's own `embedder` connections, if the current request's company has any. Otherwise the global ones. Only `enabled` connections count, ordered by `position`.
2. The `.env` block, always appended as the last link.
3. Connections still in cooldown are dropped. If that leaves nothing, the full chain is used anyway.

The first link serves the call. If there is no resolver, or the resolver throws, the `.env` block alone is used. The DB snapshot refreshes every 60 s, and immediately after an admin write in the same process.

The rate-limited embedder is cached per connection id. Editing or switching the embedder connection takes effect on the next call, with no restart.

#### What happens to stored vectors when the model or dimensions change

The library's vector indexes (`chunks`, key concepts, community, and the graph-chat `*_chat_embedding` indexes) are created at boot with `CREATE VECTOR INDEX ... IF NOT EXISTS`, sized by `ModelService.getEmbedderDimensions()`. If an index already exists, its old dimension count stays. Stored vectors are **not** re-embedded automatically.

The library ships Administrator-only endpoints that queue rebuild jobs:

- `POST /chunks/rebuild-embeddings`
- `POST /chunks/rebuild-all-embeddings` (chunks and key concepts)
- `POST /<keyConcept endpoint>/rebuild-embeddings`

The chunk job drops and recreates the `chunks` index with the current dimensions, then re-embeds every chunk with `vectoriseTextBatch`. I found no rebuild path for the graph-chat `*_chat_embedding` indexes, or for vectors you store on your own nodes. You have to drop and re-embed those yourself.

The code does not say what Neo4j does with vectors of the wrong length.

**Size check (warning only).** Each library vector index (`chunks`, key concepts, community, graph-chat) checks its own size, by name, when it is created or recreated and again every time the admin connection snapshot changes. It compares the index's `vector.dimensions` with the size of every enabled embedder connection (global and every company's) and the `.env` one, because all companies share the indexes. Each size that differs is logged as one error that names the index, both sizes, and says stored vectors must be re-embedded. Each index and size is logged once per process. Startup continues, and nothing is re-embedded for you. The check is skipped under `MOCK_AI`, never looks at app-owned vector indexes, and does not notice a model change that keeps the same size.

#### Rate limiting

The rate limiter is on by default:

- `base.config.ts` always fills `ai.embedder.rateLimit` with the defaults above.
- `LLMModule` provides `EmbedderTokenBucketService`.

As a result, `getEmbedder()` wraps the provider client in a `RateLimitedEmbedder`. It is off only if your config omits `ai.embedder.rateLimit`.

How it works:

- **Token bucket:** a Redis token bucket shared by every process using the same Redis `queue` namespace. Key: `<redis.queue>:embedder:tpm:bucket`.
  - Capacity is `tpmLimit - safetyTokens` (800,000 by default). It refills to capacity over 60 s.
- **Token estimate:** `ceil(chars / charsPerToken)` per text. This is not tiktoken.
- **Batching:** the input is split into sequential sub-batches of at most `maxBatchTokens`. Each sub-batch takes tokens from the bucket before its request.
- **Concurrency:** a per-process limit of `maxConcurrentRequests` applies, held only while the HTTP request is in flight.

### 3. How to inject it

`CoreModule` imports `LLMModule`, which is `@Global()` and exports `EmbedderService`. Any provider in an app built on the library can inject it with no extra imports:

```typescript
import { Injectable } from "@nestjs/common";
import { EmbedderService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class ArticleSearchService {
  constructor(private readonly embedder: EmbedderService) {}
}
```

`EmbedderAttribution`, `EmbedderBucketStarvedError`, `RateLimitedEmbedder` and `EmbedderTokenBucketService` are exported from the package root too.

### 4. Parameters

#### `vectoriseText(params)`

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `params.text` | `string` | yes | — | Text to embed. Over 8,000 tokens, it is sliced and the slice vectors are mean-pooled (see section 6). |
| `params.attribution` | `EmbedderAttribution` | no | `undefined` | Who the cost is recorded against. Without it, nothing is recorded. |

#### `vectoriseTextBatch(texts, attribution?)`

Positional arguments, not an object.

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `texts` | `string[]` | yes | — | Texts to embed. Texts within 8,000 tokens go to the provider as one batch, in input order. Each longer text is sliced and pooled separately. |
| `attribution` | `EmbedderAttribution` | no | `undefined` | As above. A batch writes one usage record. |

#### `EmbedderAttribution`

| Field | Type | Required | Default | What it does |
|---|---|---|---|---|
| `relationshipId` | `string` | yes | — | Id of the node the cost is recorded against. |
| `relationshipType` | `string` | yes | — | That node's **Neo4j label** (e.g. `"Article"`, not the JSON:API type `"articles"`). The recorder matches the node by label and id, so a JSON:API type or unknown label matches nothing. |
| `tokenUsageType` | `string` | no | `TokenUsageType.Embedding` (`"embedding"`) | Type written on the usage record. |

### 5. What it returns

- `vectoriseText` returns `Promise<any>`, at runtime one `number[]`.
- `vectoriseTextBatch` returns `Promise<any[]>`, at runtime `number[][]` of the same length and order as `texts`.

Both are typed `any`, so annotate the variable yourself.

A sliced, mean-pooled vector is L2-normalised. Single-call vectors are returned as the provider sent them.

### 6. Errors, retries, rate limits

There are four layers, from the innermost out.

**1. Oversized input (`EmbedderService`)**

- Every text is measured with the same tokenizer used for billing (see section 7).
- Above 8,000 tokens (`MAX_EMBED_INPUT_TOKENS`, kept below the provider's 8,192 cap), the text is cut into whitespace-aligned slices of at most 8,000 tokens.
- The slices are embedded one at a time and mean-pooled into one normalised vector. A warning is logged with the token count and the attribution.
- Nothing is dropped, and no oversized request reaches the provider.

**2. Rate limiter (`RateLimitedEmbedder`)**, when enabled

- **No capacity within `maxWaitMs`:** throws `EmbedderBucketStarvedError` (`estTokens`, `waitMs`) before any HTTP request.
- **Provider 429**, detected by status 429, or a message containing "rate limit" and "tokens per min":
  - It refunds the tokens to the bucket.
  - It sleeps for `retry-after-ms`, then `retry-after` (seconds), then a "try again in N s/ms" in the message, otherwise 60 s.
  - It retries up to `maxAttempts` total attempts, then rethrows.
- **Message containing "maximum context length" or "token limit":** rethrown at once, with no retry.
- **Any other error:** rethrown at once.
- **Sub-batch failure:** sub-batches run sequentially, and any failure rejects the whole call. There are no partial results.

**3. Connection failover (`EmbedderService`)**

- If the error is transient by `isTransientNetworkError` (from the shared module, see [Shared failure rules](#shared-failure-rules)), the connection in service is put in cooldown and the call is retried **once** on the next healthy connection. Transient means:
  - socket/DNS error codes
  - status 429 or 5xx
  - text such as "rate limit", "fetch failed" or "service unavailable"
- This happens only when the chain has at least two links. With only the `.env` block, the error propagates immediately.
- `EmbedderBucketStarvedError` is not transient by that rule (its message says "rate-limit", not "rate limit"). It is not failed over.
- In a batch, the failover wraps the main provider batch and each slice separately.

**4. Your caller**

Anything beyond that one failover is the caller's job. The service comments expect these calls to run inside BullMQ jobs with retry attempts.

**Not handled**

There is no guard for empty strings. A library comment (`common/utils/chunk-content.util.ts:13`) records that Azure rejects an empty input with a 400, which surfaces as an error. Filter out empty or whitespace-only texts before calling.

### 7. Cost and token usage recording

Providers return no usage figures, so tokens are counted locally:

- The tokenizer is js-tiktoken for the model of the link that served the call. It first tries the raw model name, then the part after the last `/` and before `@`.
- If tiktoken does not know the model, it uses `ceil(chars / EMBEDDER_CHARS_PER_TOKEN)`.
- Tokenizers are cached per model.

The rate is the serving link's `inputCostPer1MTokens`. When that link has none, the `.env` `EMBEDDER_INPUT_COST_PER_1M_TOKENS` is used, as `LLMService` does.

A usage record is written only when all of these hold:

- `attribution` has both `relationshipId` and `relationshipType`;
- the rate is greater than 0;
- a recorder exists: the `TOKEN_USAGE_RECORDER` provider if your app binds one, otherwise `TokenUsageService`.

The record contains:

- `tokens: { input: n, output: 0 }`
- `costOverride = n × rate / 1,000,000` (€)
- `applyMinimum: false`, so small calls are not rounded up to the minimum credit charge
- `model` and `provider` of the serving link

There is one record per method call. A batch is one record. When a batch failed over partway (one slice on link A, the next on link B), the record is priced and labelled as the last serving link. Failover inside one call is rare, so this is an accepted approximation.

On failure:

- A cost is recorded only if the error carries an HTTP **5xx** status, which shows the provider did work. In that case the whole input is billed, including sub-batches it may never have reached. The code accepts this over-billing on purpose.
- Errors with no status (bucket starvation, DNS, timeouts) and 4xx errors (including an exhausted 429) record nothing.
- A count of zero tokens records nothing.
- If recording itself fails, a warning is logged and the error is swallowed. It never fails the embedding call.

### 8. MOCK_AI behaviour

With `MOCK_AI=true`, `getEmbedder()` returns a fake embedder before any connection lookup:

- **Vectors:** every text becomes a zero vector of `EMBEDDER_DIMENSIONS` length. With dimensions `0`, that is an empty array.
- **No limits or failover:** no provider call, no rate limiter, no failover.
- **Slicing still runs:** inputs over 8,000 tokens are sliced, and pooled zero vectors stay zero.
- **No usage record**, whatever attribution you pass.
- **No size check** on the vector indexes.
- **Not in production:** `ModelService.onModuleInit` refuses to start with `MOCK_AI` on when `api.env === "production"`.

Cosine similarity on zero vectors is not meaningful, so semantic search in mock mode will not rank results.

### 9. Examples

#### Example 1: embed a search query and run a vector search

```typescript
import { Injectable } from "@nestjs/common";
import { EmbedderAttribution, EmbedderService } from "@carlonicora/nestjs-neo4jsonapi";
import { ArticleRepository } from "../repositories/article.repository";

@Injectable()
export class ArticleSearchService {
  constructor(
    private readonly embedder: EmbedderService,
    private readonly articleRepository: ArticleRepository,
  ) {}

  async semanticSearch(params: { query: string; projectId: string; limit: number }) {
    const query = params.query.trim();
    if (!query) return [];

    // Bill the query embedding to the project. relationshipType is the Neo4j LABEL.
    const attribution: EmbedderAttribution = {
      relationshipId: params.projectId,
      relationshipType: "Project",
    };

    const vector: number[] = await this.embedder.vectoriseText({ text: query, attribution });

    // The repository runs db.index.vector.queryNodes(...) with $vector as a parameter.
    return this.articleRepository.findByVector({ vector, limit: params.limit });
  }
}
```

#### Example 2: batch-embed during ingestion, in a BullMQ processor

```typescript
import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Job } from "bullmq";
import { EmbedderBucketStarvedError, EmbedderService } from "@carlonicora/nestjs-neo4jsonapi";
import { ParagraphRepository } from "../repositories/paragraph.repository";

@Processor("paragraph-embedding")
export class ParagraphEmbeddingProcessor extends WorkerHost {
  constructor(
    private readonly embedder: EmbedderService,
    private readonly paragraphRepository: ParagraphRepository,
  ) {
    super();
  }

  async process(job: Job<{ documentId: string }>): Promise<{ embedded: number }> {
    const paragraphs = await this.paragraphRepository.findByDocument({ documentId: job.data.documentId });

    // No empty-string guard in the service: drop blanks first.
    const withText = paragraphs.filter((p) => p.content.trim().length > 0);
    if (withText.length === 0) return { embedded: 0 };

    try {
      // One call, one provider batch (sub-batched by the rate limiter), one usage record.
      const vectors: number[][] = await this.embedder.vectoriseTextBatch(
        withText.map((p) => p.content),
        { relationshipId: job.data.documentId, relationshipType: "Document" },
      );

      // Same length and order as the input.
      for (let i = 0; i < withText.length; i++) {
        await this.paragraphRepository.updateEmbedding({ paragraphId: withText[i].id, embedding: vectors[i] });
      }
      return { embedded: withText.length };
    } catch (error) {
      if (error instanceof EmbedderBucketStarvedError) {
        // Our own bucket refused within EMBEDDER_MAX_WAIT_MS; nothing was sent or billed.
        // Rethrow so BullMQ retries the job later.
      }
      throw error;
    }
  }
}
```

Enqueue this job with `attempts` greater than 1. The service does only one failover retry itself.

### 10. Common mistakes

- **Sending empty or whitespace-only text.** There is no guard; Azure answers 400 (`chunk-content.util.ts:13`).
- **Passing a JSON:API type as `relationshipType`.** The usage record is matched on the Neo4j label. `"articles"` matches nothing, while `"Article"` does (`agents/common/usage-attribution.ts:193`).
- **Passing only one of `relationshipId` or `relationshipType`.** No usage is recorded.
- **Expecting cost records with no rate.** When neither the serving connection nor `EMBEDDER_INPUT_COST_PER_1M_TOKENS` has a rate above 0, nothing is recorded, even with attribution.
- **Setting `dimensions` to something the provider will not return.** On `openai`, `openrouter` and `azure` the value is not sent to the provider. It only sizes the indexes.
- **Changing the model or dimensions and expecting existing indexes and vectors to follow.** Indexes are `IF NOT EXISTS`. A size change is logged as an error, never fixed. Run the rebuild endpoints, or re-embed your own data.
- **Splitting a batch into many `vectoriseText` calls.** The library's own comment notes that embedding items one by one is far slower (`chunk.repository.ts:698`). Use `vectoriseTextBatch`.
- **Expecting the service to retry many times.** It retries once on the next connection, and only on transient errors with at least two connections. Retrying beyond that is the caller's job, typically BullMQ `attempts`.
- **Running `MOCK_AI` in production.** Boot fails on purpose.


## DocumentAiService — reading documents

### 1. What it is for

`DocumentAiService` sends one image of a document to Mistral Document AI (OCR) hosted on Azure AI Foundry. It gets back two things: the page text as Markdown, and a structured extraction shaped by a Zod schema you pass in.

It does not use the `@mistralai/mistralai` SDK. That SDK only targets Mistral's own cloud route (`<serverURL>/v1/ocr`), so the service POSTs straight to the Azure Foundry route with a Bearer token (`document-ai.service.ts:33-48`).

The service knows nothing about your domain. It returns `documentType` as a raw string, and you cast it to your own enum.

### 2. Configuration

#### .env variables

All of them are read into `ai.documentAi` (`base.config.ts:464-474`):

| Variable | Config field | Default | Used by `extract()`? |
|---|---|---|---|
| `DOCUMENT_AI_ENABLED` | `enabled` | `false` (only the exact string `"true"` turns it on) | **No.** The service never reads it. Check it yourself if you want a feature switch. |
| `DOCUMENT_AI_PROVIDER` | `provider` | `"azure"` | **No.** Only the Azure Foundry route exists. The admin card shows it as the `.env` default. |
| `DOCUMENT_AI_API_KEY` | `apiKey` | `""` | Yes, on the `.env` link. Sent as `Authorization: Bearer <key>`. |
| `DOCUMENT_AI_MODEL` | `model` | `""` | Yes, on the `.env` link. Sent as `model` in the request body. |
| `DOCUMENT_AI_URL` | `url` | `""` | Yes, on the `.env` link. See the URL rules below. Empty means the `.env` link is skipped. |
| `DOCUMENT_AI_API_VERSION` | `apiVersion` | `""` | Yes, on the `.env` link. Appended as `?api-version=<value>` when it is not empty. |
| `DOCUMENT_AI_COST_PER_PAGE` | `costPerPage` | `0` | Yes, on the `.env` link, to price pages when you ask the service to record usage (section 7). Euros per page. |

How the endpoint URL is built from the serving link's `url` and `apiVersion` (`document-ai.service.ts:134-137`):

1. Trailing slashes are removed from the URL.
2. If the URL already ends in `/ocr`, it is used as is. If not, `/providers/mistral/azure/ocr` is appended.
3. If `apiVersion` is set, `?api-version=<value>` is added.

So both forms work:

```
DOCUMENT_AI_URL=https://my-resource.services.ai.azure.com
DOCUMENT_AI_URL=https://my-resource.services.ai.azure.com/providers/mistral/azure/ocr
```

#### Admin AI connection type

The admin AI connections feature has a `documentAi` connection type. Its provider registry offers a single `custom` row with the fields `apiKey` (secret), `model`, `url`, `apiVersion` and `costPerPage` (`ai-provider.registry.ts:301-316`). `extract()` walks the `documentAi` chain through the [shared runner](#shared-failure-rules): the company's `documentAi` connections if it has any, otherwise the global ones, then the `.env` block last.

- A link needs a `url`. Every other field is sent as it is, empty or not.
- Every setting comes from the serving link: `url`, `apiKey`, `model`, `apiVersion` and `costPerPage`.
- With no admin connection, the `.env` link sends the same request as before.

### 3. How to inject it

`LLMModule` is `@Global()` and exports `DocumentAiService` (`llm.module.ts:19-61`). `CoreModule` registers `LLMModule`, so any provider in your app can inject the service without importing a module:

```typescript
import { Injectable } from "@nestjs/common";
import { DocumentAiService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class ReceiptReaderService {
  constructor(private readonly documentAi: DocumentAiService) {}
}
```

The service depends on `ConfigService<BaseConfigInterface>` and `ModelService`, plus `TokenUsageService` / `TOKEN_USAGE_RECORDER` when they are registered. `LLMModule` provides all of them, so no app wiring is needed.

### 4. Parameters

`DocumentAiService` has one public method, `extract(params)`.

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `params.imageDataUrl` | `string` | Yes | none | The document to read. It goes into the request unchanged as `document: { type: "image_url", image_url: <value> }`. The service does not check it at all. In practice this is a data URL (`data:image/png;base64,...`, `data:image/jpeg;base64,...`) or a URL the provider can fetch. Which formats work is up to the provider: the service always sends `type: "image_url"` and never `document_url`, so the code does not show whether a PDF is accepted here. |
| `params.outputSchema` | `ZodType<any>` | Yes | none | Describes the structured extraction you want. `convertZodToJsonSchema` turns it into JSON Schema (OpenAPI 3.0 target) and it is sent as `document_annotation_format.json_schema.schema`, with `name: "id_document_extraction"` and `strict: false`. Neither the name nor `strict` can be changed. |
| `params.relationshipId` | `string` | No | none | With `relationshipType`, the node the usage is recorded against (section 7). |
| `params.relationshipType` | `string` | No | none | Neo4j label of that node. Giving only one of the two logs a warning and records nothing. |
| `params.tokenUsageType` | `string` | No | `TokenUsageType.DocumentAi` (`"document_ai"`) | Type written on the usage record. |

The return mapping reads three top-level keys from the provider's annotation: `documentType`, `fields` and `confidence`. Build your schema around them (see section 10).

### 5. What it returns

`Promise<{ documentType, fields, confidence, tokenUsage, ocrText, pages, servedBy }>`:

| Field | Type | Source |
|---|---|---|
| `documentType` | `string \| null` | `annotation.documentType`. `null` when it is missing. |
| `fields` | `Record<string, any>` | `annotation.fields`. `{}` when it is missing. |
| `confidence` | `number` | `annotation.confidence` when it is a number. **`90` when it is not.** |
| `tokenUsage` | `{ input: number; output: number }` | Always `{ input: 0, output: 0 }`. OCR is billed per page. |
| `ocrText` | `string` | Each `pages[].markdown` joined with a blank line, then trimmed. `""` when the response has no `pages` array. |
| `pages` | `number` | `pages.length` from the response, or `0`. This is the cost signal. |
| `servedBy` | `AiServedBy` | The connection that read the document, with its `costPerPage` (see [`servedBy`](#servedby)). Optional in the type so existing test doubles compile; the library always sets it. |

The annotation is read from `document_annotation`, or from `documentAnnotation` if that is missing, and must be a JSON **string**. Any other key your schema puts in the annotation is parsed and then dropped. Only the three keys above come back.

### 6. Errors and retries

The call follows the [shared failure rules](#shared-failure-rules):

- 120 s timeout per attempt, fixed. `AI_REQUEST_TIMEOUT_MS` does not apply. A timed-out link is cooled down.
- At most 3 attempts. Same-link retries wait 1 s, then 2 s, plus up to 0.5 s of jitter.
- Any failure moves to the next link. Links that failed retryable or broken cool down for `AI_CONNECTION_COOLDOWN_MINUTES`.
- A 2xx with a missing or unparseable annotation is unusable output. It is retried like a retryable failure, and the link is not cooled.

| Situation | What is thrown |
|---|---|
| No link with a `url` | `Error("Document AI is not configured")`, before any request |
| Every attempt failed, and the last one had an HTTP status | `Error("Document AI OCR failed: <status> <detail>")` |
| Every attempt failed, and the last one had no status (timeout, network error, missing or unparseable annotation) | `Error("Document AI OCR failed: <detail>")` |

The detail is capped at 500 characters, without URL query strings. The runner's `AiCallError` is attached as `cause`. An empty API key is not checked before the request goes out, so it shows up as an HTTP error.

### 7. Cost and usage recording

Usage is billed per page. Pass both `relationshipId` and `relationshipType` and the service writes the record itself:

- cost = `pages × costPerPage` of the serving link, sent as `costOverride`, with `applyMinimum: false`;
- labelled with the serving link's model and provider;
- type `tokenUsageType`, default `TokenUsageType.DocumentAi` (`"document_ai"`). The usage page shows it as "Document reading";
- written through the app's `TOKEN_USAGE_RECORDER` when bound, otherwise `TokenUsageService`.

No record is written when:

- neither relationship field is given;
- only one is given (a warning is logged);
- the cost is 0 (`costPerPage` 0 or unset, or 0 pages);
- `MOCK_AI` is on.

A recording failure is logged as a warning, and `extract()` still returns its result.

**Do not record twice.** If your code already records pages itself, do not also pass the relationship fields, or every page is counted twice. To record yourself, use `pages × servedBy.costPerPage` as `costOverride` and `servedBy.model` / `servedBy.provider` as labels.

### 8. MOCK_AI behaviour

With `MOCK_AI=true`, `extract()` returns `documentType: null`, `fields` from a mock object built from `outputSchema` (its `fields`, or `{}`), `confidence: 90`, `ocrText: ""`, `pages: 0`, zero tokens and `servedBy: MOCK_SERVED_BY`. No request goes out, and no usage record or warning is written, whatever relationship fields you pass.

### 9. Examples

#### Example 1: extracting an invoice from an uploaded image

```typescript
import { BadRequestException, Injectable } from "@nestjs/common";
import { z } from "zod";
import { DocumentAiService } from "@carlonicora/nestjs-neo4jsonapi";

export enum InvoiceKind {
  Invoice = "invoice",
  CreditNote = "credit_note",
}

// documentType, fields and confidence are the three top-level keys extract() reads.
const invoiceSchema = z.object({
  documentType: z.enum(["invoice", "credit_note"]).nullable().describe("The kind of document shown"),
  fields: z.object({
    supplierName: z.string().nullable(),
    invoiceNumber: z.string().nullable(),
    issueDate: z.string().nullable().describe("ISO 8601 date, YYYY-MM-DD"),
    totalAmount: z.number().nullable(),
    currency: z.string().nullable().describe("ISO 4217 code"),
  }),
  confidence: z.number().describe("0-100, how sure the extraction is"),
});

@Injectable()
export class InvoiceReaderService {
  constructor(private readonly documentAi: DocumentAiService) {}

  async read(file: { buffer: Buffer; mimeType: string }) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)) {
      throw new BadRequestException("Upload an image of the invoice");
    }
    const imageDataUrl = `data:${file.mimeType};base64,${file.buffer.toString("base64")}`;

    const result = await this.documentAi.extract({ imageDataUrl, outputSchema: invoiceSchema });

    return {
      kind: result.documentType as InvoiceKind | null, // the service returns a raw string
      supplierName: result.fields.supplierName ?? null,
      invoiceNumber: result.fields.invoiceNumber ?? null,
      issueDate: result.fields.issueDate ?? null,
      totalAmount: result.fields.totalAmount ?? null,
      currency: result.fields.currency ?? null,
      confidence: result.confidence, // 90 when the model did not return a number
      rawText: result.ocrText,
    };
  }
}
```

#### Example 2: feature switch and per-page cost recording

```typescript
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ZodType } from "zod";
import { BaseConfigInterface, ConfigAiInterface, DocumentAiService } from "@carlonicora/nestjs-neo4jsonapi";

@Injectable()
export class ScannedFormService {
  constructor(
    private readonly documentAi: DocumentAiService,
    private readonly config: ConfigService<BaseConfigInterface>,
  ) {}

  async scan(params: { formId: string; imageDataUrl: string; schema: ZodType<any> }) {
    // extract() ignores DOCUMENT_AI_ENABLED, so check it here.
    if (!this.config.get<ConfigAiInterface>("ai").documentAi.enabled) {
      throw new ServiceUnavailableException("Document reading is turned off");
    }

    // Retries and failover happen inside extract(). With both relationship fields,
    // the service records pages × costPerPage of the connection that read the document.
    const result = await this.documentAi.extract({
      imageDataUrl: params.imageDataUrl,
      outputSchema: params.schema,
      relationshipId: params.formId,
      relationshipType: "Form", // Neo4j label, not a JSON:API type
    });

    return result; // result.servedBy names the connection that answered
  }
}
```

### 10. Common mistakes

- **Relying on `DOCUMENT_AI_ENABLED`.** The service does not check it. If you leave it `false`, calls still go out.
- **Using a schema without `documentType`, `fields` and `confidence` at the top level.** Every other key is dropped. A missing `confidence` quietly becomes `90`, which looks like a confident result.
- **Expecting a typed `documentType`.** It is a raw `string | null`. Cast or check it against your own enum.
- **Pricing OCR by tokens.** `tokenUsage` is always zero. Pass the relationship fields and let the service price pages, or use `pages × servedBy.costPerPage` yourself.
- **Recording pages yourself and also passing the relationship fields.** Every page is then counted twice.
- **Pricing with the `.env` `costPerPage` when admin `documentAi` connections exist.** The serving connection may have another price. Use `servedBy`.
- **Wrapping `extract()` in your own retry loop.** It already retries and walks the chain, so an outer loop multiplies the attempts.

