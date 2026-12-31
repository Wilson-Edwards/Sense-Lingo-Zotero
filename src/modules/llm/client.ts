/**
 * Minimal OpenAI-compatible chat client.
 *
 * `fetch` is available in the Zotero 7 sandbox, and every provider we support
 * (OpenAI, DeepSeek, self-hosted gateways) speaks the same
 * `POST {base}/chat/completions` protocol.
 */

import { log, warn } from "../../utils/logger";
import type { DisableThinkingMode, EffectiveProviderConfig } from "./providers";
import { resolveWebApis, type ResolvedWebApis } from "./runtime";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type LlmErrorCode =
  | "NOT_CONFIGURED"
  | "TIMEOUT"
  | "ABORTED"
  | "HTTP"
  | "NETWORK"
  | "PARSE"
  | "EMPTY";

/**
 * Provider-reported token usage, all optional.
 *
 * Gateways differ in what they return (and some return nothing), so every
 * field is optional and a missing value stays unknown instead of becoming 0.
 * `cachedPromptTokens` / `reasoningTokens` are already part of
 * `promptTokens` / `completionTokens`; never add them to a total twice.
 */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Prompt tokens served from the provider's cache. */
  cachedPromptTokens?: number;
  /** Reasoning tokens, when the provider reports them separately. */
  reasoningTokens?: number;
}

interface CompletionMetadata {
  finishReason?: string;
  completionTokens?: number;
  usage?: TokenUsage;
}

type ResponseIssue =
  "INVALID_JSON" | "INVALID_RESPONSE" | "NO_CHOICE" | "EMPTY_CONTENT";

export class LlmError extends Error {
  public readonly code: LlmErrorCode;
  public readonly status?: number;
  public readonly detail?: string;
  public readonly retryAfterMs?: number;
  public readonly responseIssue?: ResponseIssue;
  public readonly completion?: CompletionMetadata;

  constructor(
    code: LlmErrorCode,
    message: string,
    options: {
      status?: number;
      detail?: string;
      retryAfterMs?: number;
      responseIssue?: ResponseIssue;
      completion?: CompletionMetadata;
    } = {},
  ) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    this.status = options.status;
    this.detail = options.detail;
    this.retryAfterMs = options.retryAfterMs;
    this.responseIssue = options.responseIssue;
    this.completion = options.completion;
  }
}

/** Parse either Retry-After seconds or an HTTP date. */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** Strip trailing slashes and add `/v1` when the user typed a bare host. */
export function normalizeBaseURL(baseURL: string): string {
  const url = (baseURL ?? "").trim().replace(/\/+$/, "");
  if (!url) {
    return "";
  }
  const withoutScheme = url.replace(/^https?:\/\//i, "");
  return withoutScheme.includes("/") ? url : `${url}/v1`;
}

export function buildChatEndpoint(baseURL: string): string {
  const url = normalizeBaseURL(baseURL);
  if (!url) {
    return "";
  }
  return /\/chat\/completions$/i.test(url) ? url : `${url}/chat/completions`;
}

/**
 * URL of the model list, e.g. `https://api.openai.com/v1/models`.
 *
 * Most providers expose `/models`; a preset that keeps its catalogue elsewhere
 * passes the path in through `modelsPath`.
 */
export function buildModelsEndpoint(
  baseURL: string,
  modelsPath = "/models",
): string {
  const url = normalizeBaseURL(baseURL);
  if (!url) {
    return "";
  }
  const path = modelsPath.startsWith("/") ? modelsPath : `/${modelsPath}`;
  return url.endsWith(path) ? url : `${url}${path}`;
}

/** Length of the random part of a session id, in bytes. */
const SESSION_ID_BYTES = 16;

/** Random bytes from the strongest source this scope exposes. */
function randomBytes(count: number): Uint8Array {
  const bytes = new Uint8Array(count);
  const cryptoApi = (
    globalThis as unknown as {
      crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
    }
  ).crypto;
  if (typeof cryptoApi?.getRandomValues === "function") {
    try {
      cryptoApi.getRandomValues(bytes);
      return bytes;
    } catch {
      // A `crypto` borrowed from another realm can refuse the call; the
      // fallback below still produces an id the gateway accepts.
    }
  }
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

/**
 * A fresh id for one conversation.
 *
 * Command Code requires one stable `CommandCode-Session-Id` per conversation
 * (printable ASCII, at most 256 characters) and a new value for the next one;
 * every translation here is its own one-request conversation, so the id is
 * minted per request. A UUID v4 is 36 characters of hex and hyphens, which is
 * well inside that limit.
 *
 * `crypto.randomUUID` is not guaranteed to exist in the plugin sandbox (which
 * has neither `AbortController` nor, on some builds, a readable `Response`
 * body), so the UUID is assembled here from whichever random source is left.
 */
export function createSessionId(): string {
  const bytes = randomBytes(SESSION_ID_BYTES);
  // Version 4 and the RFC 4122 variant, so the value looks like a normal UUID.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10, 16).join(""),
  ].join("-");
}

const MODEL_WRAPPER_KEYS = ["data", "models", "items", "results"] as const;

interface ModelEntry {
  id: string;
  /**
   * Endpoints the catalogue declares for this model, when it declares any.
   * A gateway that serves everything usually omits the field entirely.
   */
  endpoints?: string[];
  /** Kind of model as declared by the catalogue, e.g. `chat` or `embedding`. */
  type?: string;
}

function endpointsOf(record: Record<string, unknown>): string[] | undefined {
  const raw = record.supported_endpoints;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return raw.filter((path): path is string => typeof path === "string");
}

function typeOf(record: Record<string, unknown>): string | undefined {
  return typeof record.type === "string" ? record.type : undefined;
}

/**
 * Pull model entries out of whatever shape a catalogue endpoint answers with.
 *
 * The OpenAI list (`{ object: "list", data: [{ id }] }`) is the common case;
 * gateways also answer with a bare array, a `models` array, or a map keyed by
 * model id, and all of those are accepted so one parser works for every
 * preset.
 */
function collectModelEntries(value: unknown, depth: number): ModelEntry[] {
  if (depth > 3 || value == null) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry): ModelEntry[] => {
      if (typeof entry === "string") {
        return [{ id: entry }];
      }
      if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        for (const key of ["id", "model", "slug", "name"] as const) {
          if (typeof record[key] === "string") {
            return [
              {
                id: record[key] as string,
                endpoints: endpointsOf(record),
                type: typeOf(record),
              },
            ];
          }
        }
      }
      return [];
    });
  }
  if (typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  for (const key of MODEL_WRAPPER_KEYS) {
    if (key in record) {
      const entries = collectModelEntries(record[key], depth + 1);
      if (entries.length) {
        return entries;
      }
    }
  }
  // Some catalogues are a plain map of `{ "<model id>": { ... } }`; the wrapper
  // keys above are skipped so `object` / `success` metadata cannot leak in.
  const entries = Object.entries(record).filter(
    ([key]) =>
      !(MODEL_WRAPPER_KEYS as readonly string[]).includes(key) &&
      !["object", "success", "error", "message", "status"].includes(key),
  );
  if (
    entries.length &&
    entries.every(([, entry]) => entry && typeof entry === "object")
  ) {
    return entries.map(([key]) => ({ id: key }));
  }
  return [];
}

/**
 * Read the model ids out of a catalogue payload.
 *
 * `requiredEndpoint` drops ids the catalogue declares as served elsewhere only.
 * Command Code lists every model with `supported_endpoints`, and its Claude
 * ids answer `must be called via /provider/v1/messages` on the chat route, so
 * they must not be offered. An id whose entry declares no endpoints is kept:
 * most gateways omit the field and serve everything.
 *
 * `modelType` keeps only entries that declare that kind: OpenCode Go's
 * catalogue mixes chat models with decision and embedding ones (`type`).
 * Entries without a `type` are kept for the same reason as above.
 */
export function parseModelIds(
  payload: unknown,
  requiredEndpoint = "",
  modelType = "",
): string[] {
  const ids = collectModelEntries(payload, 0)
    .filter(
      (entry) =>
        (!requiredEndpoint ||
          !entry.endpoints?.length ||
          entry.endpoints.includes(requiredEndpoint)) &&
        (!modelType || !entry.type || entry.type === modelType),
    )
    .map((entry) => entry.id.trim())
    .filter(Boolean);
  return [...new Set(ids)];
}

/**
 * Keep only the ids the preset can actually call, and top them up with the ones
 * baked into the preset.
 *
 * A catalogue can be broader than one credential: Cline's `/models` lists the
 * whole pay-as-you-go catalogue and none of the `cline-pass/...` aliases, so a
 * ClinePass key would otherwise be offered models outside its subscription.
 */
export function selectModelIds(
  ids: readonly string[],
  modelPrefix: string,
  fallbackModels: readonly string[],
): string[] {
  const scoped = modelPrefix
    ? ids.filter((id) => id.startsWith(modelPrefix))
    : [...ids];
  if (!scoped.length) {
    return [...new Set(fallbackModels)];
  }
  return [...new Set([...scoped, ...fallbackModels])];
}

function contentToString(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("");
  }
  return "";
}

interface ParsedCompletion extends CompletionMetadata {
  content: string;
  model?: string;
}

/** Only non-negative safe integers are real token counts. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Read the `usage` object of a chat-completions payload.
 *
 * OpenAI reports detail counters under `prompt_tokens_details` /
 * `completion_tokens_details`; DeepSeek also exposes
 * `prompt_cache_hit_tokens`. Unknown fields are ignored and an absent counter
 * stays absent, so the job can report usage coverage instead of a fake zero.
 */
export function parseUsage(value: unknown): TokenUsage | undefined {
  const record = recordOf(value);
  if (!record) {
    return undefined;
  }
  const promptDetails = recordOf(record.prompt_tokens_details) ?? {};
  const completionDetails = recordOf(record.completion_tokens_details) ?? {};
  const usage: TokenUsage = {};
  const promptTokens =
    tokenCount(record.prompt_tokens) ?? tokenCount(record.input_tokens);
  const completionTokens =
    tokenCount(record.completion_tokens) ?? tokenCount(record.output_tokens);
  const totalTokens = tokenCount(record.total_tokens);
  const cachedPromptTokens =
    tokenCount(promptDetails.cached_tokens) ??
    tokenCount(record.prompt_cache_hit_tokens);
  const reasoningTokens =
    tokenCount(completionDetails.reasoning_tokens) ??
    tokenCount(record.reasoning_tokens);
  if (promptTokens !== undefined) usage.promptTokens = promptTokens;
  if (completionTokens !== undefined) usage.completionTokens = completionTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  if (cachedPromptTokens !== undefined) {
    usage.cachedPromptTokens = cachedPromptTokens;
  }
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
  return Object.keys(usage).length ? usage : undefined;
}

/** Pull the assistant message out of a chat-completions payload. */
export function parseChatCompletion(payload: unknown): ParsedCompletion {
  if (!payload || typeof payload !== "object") {
    throw new LlmError("PARSE", "Response is not a JSON object", {
      responseIssue: "INVALID_RESPONSE",
    });
  }
  const body = payload as {
    model?: unknown;
    choices?: Array<{
      message?: { content?: unknown };
      finish_reason?: unknown;
    }>;
    usage?: unknown;
  };
  const choice = body.choices?.[0];
  const tokens = recordOf(body.usage)?.completion_tokens;
  const usage = parseUsage(body.usage);
  const completion: CompletionMetadata = {};
  // Only retain known statuses. A gateway can put arbitrary text in this field.
  if (typeof choice?.finish_reason === "string") {
    completion.finishReason =
      /^(stop|length|content_filter|tool_calls|function_call|end_turn|max_tokens|error)$/.test(
        choice.finish_reason,
      )
        ? choice.finish_reason
        : "other";
  }
  const completionTokens = usage?.completionTokens ?? tokenCount(tokens);
  if (completionTokens !== undefined) {
    completion.completionTokens = completionTokens;
  }
  if (usage) {
    completion.usage = usage;
  }
  const content = contentToString(choice?.message?.content).trim();
  if (!content) {
    // Keep whatever the provider did report, so an empty or truncated answer
    // still contributes its usage and finish reason to the job's totals.
    throw new LlmError("EMPTY", "Model returned an empty message", {
      responseIssue: choice ? "EMPTY_CONTENT" : "NO_CHOICE",
      completion,
    });
  }
  return {
    content,
    model: typeof body.model === "string" ? body.model : undefined,
    ...completion,
  };
}

export function extractErrorMessage(payload: unknown): string {
  if (payload && typeof payload === "object") {
    const body = payload as {
      error?: unknown;
      message?: unknown;
    };
    // ClinePass answers `{ "error": "Unauthorized: ..." }` (a string), while
    // OpenAI-compatible gateways nest the text under `error.message`.
    if (typeof body.error === "string" && body.error.trim()) {
      return body.error;
    }
    if (
      body.error &&
      typeof body.error === "object" &&
      typeof (body.error as { message?: unknown }).message === "string"
    ) {
      return (body.error as { message: string }).message;
    }
    if (typeof body.message === "string") {
      return body.message;
    }
  }
  return "";
}

/** Never let a provider echo credentials into UI errors or debug logs. */
export function redactCredential(text: string, apiKey = ""): string {
  let safe = text ?? "";
  const key = apiKey.trim();
  if (key) {
    safe = safe.split(key).join("[REDACTED]");
  }
  return safe.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]");
}

/** Pull the incremental text (and optional usage) out of one streamed chunk. */
export function parseStreamChunk(payload: unknown): {
  delta: string;
  model?: string;
  usage?: TokenUsage;
} {
  if (!payload || typeof payload !== "object") {
    return { delta: "" };
  }
  const body = payload as {
    model?: unknown;
    choices?: Array<{ delta?: { content?: unknown } }>;
    usage?: unknown;
  };
  const result: { delta: string; model?: string; usage?: TokenUsage } = {
    delta: contentToString(body.choices?.[0]?.delta?.content),
    model: typeof body.model === "string" ? body.model : undefined,
  };
  // Some gateways attach the final usage counters to the last chunk.
  const usage = parseUsage(body.usage);
  if (usage) {
    result.usage = usage;
  }
  return result;
}

interface StreamAccumulator {
  content: string;
  /** Every decoded byte, kept so a non-SSE body can still be parsed. */
  raw: string;
  chunks: number;
  model?: string;
  usage?: TokenUsage;
  done: boolean;
}

/**
 * Feed one line of an SSE response into the accumulator.
 *
 * `event:` / `id:` lines and comments (`: ping`) are skipped. A malformed
 * `data:` payload is ignored instead of aborting the request: gateways
 * occasionally emit non-JSON keep-alives, and dropping a whole translation
 * over one of them would be worse than skipping it.
 */
function consumeStreamLine(
  line: string,
  state: StreamAccumulator,
  onDelta?: (delta: string) => void,
): void {
  const trimmed = line.replace(/\r$/, "");
  if (!trimmed.startsWith("data:")) {
    return;
  }
  const data = trimmed.slice(5).trim();
  if (!data) {
    return;
  }
  if (data === "[DONE]") {
    state.done = true;
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return;
  }
  const streamError = extractErrorMessage(payload);
  if (streamError) {
    throw new LlmError("HTTP", `Stream error: ${streamError}`, {
      detail: streamError,
    });
  }
  const chunk = parseStreamChunk(payload);
  if (chunk.model) {
    state.model = chunk.model;
  }
  if (chunk.usage) {
    // A provider may repeat or extend the counter; the last complete value wins.
    state.usage = chunk.usage;
  }
  if (chunk.delta) {
    state.content += chunk.delta;
    onDelta?.(chunk.delta);
  }
}

/**
 * Consume a readable response body.
 *
 * `onActivity` fires on every received chunk so the caller can implement an
 * inactivity timeout: a long translation may legitimately take longer than one
 * timeout window, but a stalled connection still has to fail.
 */
async function readEventStream(
  body: ReadableStream,
  onDelta: ((delta: string) => void) | undefined,
  onActivity: () => void,
  decoder: TextDecoder,
): Promise<StreamAccumulator> {
  const state: StreamAccumulator = {
    content: "",
    raw: "",
    chunks: 0,
    done: false,
  };
  const reader = body.getReader() as ReadableStreamDefaultReader;
  let buffer = "";
  try {
    while (!state.done) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      onActivity();
      const text = decoder.decode(value as Uint8Array, { stream: true });
      state.chunks += 1;
      state.raw += text;
      buffer += text;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        consumeStreamLine(line, state, onDelta);
        if (state.done) {
          break;
        }
        newline = buffer.indexOf("\n");
      }
    }
    if (!state.done) {
      const tail = buffer + decoder.decode();
      if (tail) {
        consumeStreamLine(tail, state, onDelta);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream is already closed or aborted; nothing left to release.
    }
  }
  return state;
}

/** For event streams that arrive as one buffered string (no body reader). */
function parseEventStreamText(
  text: string,
  onDelta?: (delta: string) => void,
): StreamAccumulator {
  const state: StreamAccumulator = {
    content: "",
    raw: text,
    chunks: 1,
    done: false,
  };
  for (const line of text.split("\n")) {
    if (state.done) {
      break;
    }
    consumeStreamLine(line, state, onDelta);
  }
  return state;
}

function contentTypeOf(response: Response): string {
  try {
    return response.headers?.get?.("content-type") ?? "";
  } catch {
    // Headers of a response created in another realm may not be readable.
    return "";
  }
}

/**
 * The streaming body, when this realm can actually read it.
 *
 * Some Zotero scopes hand back a `Response` whose `body` is missing or throws
 * on access even though the server streamed it; the request then has to be
 * read as one buffered string, which is why the caller warns about it.
 */
function readableBody(response: Response): ReadableStream | null {
  try {
    const body = response.body as unknown as ReadableStream | null;
    if (
      body &&
      typeof (body as { getReader?: unknown }).getReader === "function"
    ) {
      return body;
    }
  } catch {
    // Reading `body` can throw across compartments (e.g. in the plugin sandbox).
  }
  return null;
}

/**
 * Read a response that was requested with `stream: true`.
 *
 * Most OpenAI-compatible providers answer with `text/event-stream`, but some
 * gateways ignore the flag and return a single JSON body; both are accepted so
 * flipping the setting cannot break a working provider. A body is read
 * incrementally unless the provider declared JSON, so a gateway that labels an
 * event stream as `text/plain` still streams instead of buffering.
 */
async function readStreamedResponse(
  response: Response,
  onDelta: ((delta: string) => void) | undefined,
  onActivity: () => void,
  apis: ResolvedWebApis | null,
): Promise<ParsedCompletion> {
  const contentType = contentTypeOf(response);
  const body = readableBody(response);

  if (!body) {
    warn(
      "streaming unavailable: response has no readable body, waiting for the full answer",
    );
  }

  if (body && !contentType.includes("json")) {
    const state = await readEventStream(
      body,
      onDelta,
      onActivity,
      apis?.createTextDecoder() ?? new TextDecoder(),
    );
    log(
      "stream finished",
      `${state.chunks} chunk(s),`,
      `${state.content.length} char(s)`,
    );
    if (state.content) {
      return {
        content: state.content,
        model: state.model,
        ...(state.usage ? { usage: state.usage } : {}),
      };
    }
    // The body was readable but carried no `data:` payload: an unusual
    // content-type must not lose a normal JSON answer.
    const raw = state.raw.trim();
    return raw.startsWith("{")
      ? parseChatCompletion(parseJsonBody(raw))
      : { content: "" };
  }

  if (contentType.includes("json")) {
    log("provider ignored stream, reading a JSON response");
  }

  const text = await response.text();
  onActivity();
  if (!text.trim()) {
    return { content: "" };
  }
  if (!text.trimStart().startsWith("data:")) {
    // Not an event stream at all: parse it as a regular completion.
    return parseChatCompletion(parseJsonBody(text));
  }
  const state = parseEventStreamText(text, onDelta);
  return {
    content: state.content,
    model: state.model,
    ...(state.usage ? { usage: state.usage } : {}),
  };
}

function parseJsonBody(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new LlmError("PARSE", "Response is not valid JSON", {
      detail: text.slice(0, 200),
      responseIssue: "INVALID_JSON",
    });
  }
}

/** Longest raw answer a debug log keeps. A format slip shows up in the head. */
export const RESPONSE_LOG_CHARS = 4000;

/**
 * Optional debug echo of the model's answer.
 *
 * Callers only set it while verbose logging is on, so a reply never reaches the
 * log by accident. `context` should repeat identifiers and sizes, not the word
 * and sentence the matching request line already holds.
 */
export interface ResponseLogOptions {
  label: string;
  context?: Record<string, unknown>;
  /** Defaults to `RESPONSE_LOG_CHARS`. */
  maxChars?: number;
}

export interface ChatRequestOptions {
  messages: ChatMessage[];
  config: EffectiveProviderConfig;
  /** Optional debug context. Log the actual POST body, never headers or the URL. */
  requestLog?: { label: string; context: Record<string, unknown> };
  /** Optional debug echo of the answer text, credential-redacted and truncated. */
  responseLog?: ResponseLogOptions;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  /** Overrides `config.timeoutMs`. */
  timeoutMs?: number;
  /** Cancels the request independently of its inactivity timeout. */
  signal?: AbortSignal;
  /**
   * Called with the text of every streamed chunk, so the UI can render the
   * translation while it is still being generated. Only used when
   * `config.stream` is on; the complete text is still returned at the end.
   */
  onDelta?: (delta: string) => void;
}

export interface ChatResult extends CompletionMetadata {
  content: string;
  model: string;
  elapsedMs: number;
  /** True when at least one incremental delta was received. */
  streamed: boolean;
}

/**
 * Write one answer into the debug log.
 *
 * The answer is the only evidence for a rejected batch: `MISSING_US_LABEL`
 * says a line lacked the label, but not what the model wrote instead. Numbers
 * come first so a reader can sort replies by size, `text` last because it is
 * the long field. The credential is redacted before truncation, and JSON
 * escaping keeps a multi-line answer on one log line.
 */
function logResponse(
  spec: ResponseLogOptions | undefined,
  config: EffectiveProviderConfig,
  answer: {
    content: string;
    finishReason?: string;
    completionTokens?: number;
    elapsedMs: number;
  },
): void {
  if (!spec) {
    return;
  }
  const limit = Math.max(1, Math.floor(spec.maxChars ?? RESPONSE_LOG_CHARS));
  const raw = answer.content ?? "";
  const text = redactCredential(raw, config.apiKey);
  log(spec.label, {
    ...spec.context,
    provider: config.provider,
    model: config.model,
    finishReason: answer.finishReason ?? null,
    completionTokens: answer.completionTokens ?? null,
    elapsedMs: answer.elapsedMs,
    // `chars` matches `responseChars` in the batch warning; both count the
    // answer as received, before redaction or truncation.
    chars: raw.length,
    loggedChars: Math.min(text.length, limit),
    truncated: text.length > limit,
    text: text.slice(0, limit),
  });
}

/**
 * Body fragments that ask a gateway to skip the reasoning phase.
 *
 * Measured against the live gateways: Cline reads `reasoning: { enabled:
 * false }` (Qwen and Kimi stop emitting reasoning tokens; DeepSeek and GLM
 * ignore it), while Ollama Cloud ignores that object and only
 * `reasoning_effort: "none"` turns thinking off (`"minimal"`, `"low"`,
 * `think: false` and `reasoning: { enabled: false }` all keep reasoning). A
 * model that mandates reasoning answers `400 Reasoning is mandatory…` — which
 * is why `chatCompletion` retries once without the fragment.
 */
const NO_THINKING_FRAGMENTS: Record<
  DisableThinkingMode,
  Record<string, unknown>
> = {
  reasoning: { reasoning: { enabled: false } },
  reasoning_effort: { reasoning_effort: "none" },
};

/**
 * Models that answered "reasoning is mandatory" once, keyed by
 * `baseURL|model`. Remembering them keeps later translations from paying the
 * doomed first round trip.
 */
const thinkingMandatory = new Set<string>();

/** Test seam: forget which models refuse the "no thinking" hint. */
export function resetThinkingSupportCache(): void {
  thinkingMandatory.clear();
}

function thinkingHintKey(config: { baseURL: string; model: string }): string {
  return `${config.baseURL}|${config.model}`;
}

function isReasoningMandatory(error: unknown): boolean {
  if (!(error instanceof LlmError)) {
    return false;
  }
  const detail = `${error.detail ?? ""} ${error.message}`.toLowerCase();
  return (
    detail.includes("reasoning is mandatory") ||
    detail.includes("reasoning cannot be disabled")
  );
}

/**
 * Run one chat completion, streaming when `config.stream` is on.
 *
 * Every failure is normalized into an `LlmError` with a stable `code` so the UI
 * can show a localized message instead of a raw stack trace.
 */
export async function chatCompletion(
  options: ChatRequestOptions,
): Promise<ChatResult> {
  const { config, messages } = options;
  const endpoint = buildChatEndpoint(config.baseURL);
  if (!config.apiKey || !endpoint || !config.model) {
    throw new LlmError("NOT_CONFIGURED", "Missing API key, base URL or model");
  }
  /**
   * Prefer a real window scope. The plugin sandbox exposes `fetch` but no
   * `AbortController` (so `requestTimeoutMs` silently did nothing), and on
   * some builds its `Response` has no readable body, which turns streaming
   * into one buffered answer. Tests inject `fetchImpl` and keep the ambient
   * APIs instead.
   */
  const apis = options.fetchImpl ? null : resolveWebApis();
  const doFetch = options.fetchImpl ?? apis?.fetch ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new LlmError("NETWORK", "fetch is not available in this environment");
  }

  const timeoutMs = options.timeoutMs ?? config.timeoutMs;
  const controller = apis
    ? apis.createAbortController()
    : typeof AbortController === "function"
      ? new AbortController()
      : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const abortFromCaller = (): void => controller?.abort();
  if (options.signal?.aborted) {
    abortFromCaller();
  } else {
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  }
  /**
   * With streaming, a response can legitimately stay open longer than one
   * timeout window, so the timer measures inactivity and is re-armed each time
   * a chunk arrives. Non-streaming requests behave exactly as before.
   */
  const armTimeout = (): void => {
    if (!controller) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };

  const hintKey = thinkingHintKey(config);
  /**
   * One conversation id per call, reused by the retry below: the gateway wants
   * one stable value per conversation and a new value for the next one, and a
   * retry is still the same conversation. Presets with no `sessionIdHeader`
   * send nothing, so a gateway that would reject an unknown header is safe.
   */
  const sessionId = config.sessionIdHeader ? createSessionId() : "";
  // A model that already refused the hint must not be asked again.
  const skipThinking =
    config.disableThinking && !thinkingMandatory.has(hintKey);
  /** Set once a chunk reached the UI: a retry would duplicate that text. */
  let streamed = false;
  const onDelta = options.onDelta
    ? (delta: string) => {
        streamed = true;
        options.onDelta?.(delta);
      }
    : undefined;

  let send = 0;
  const attempt = async (withHint: boolean): Promise<ChatResult> => {
    armTimeout();
    const startedAt = Date.now();
    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      temperature: config.temperature,
      max_tokens: config.maxTokens,
      stream: config.stream,
    };
    if (withHint) {
      Object.assign(body, NO_THINKING_FRAGMENTS[config.disableThinkingMode]);
    }

    if (options.requestLog) {
      // The gateway may require a second POST without the reasoning hint.
      // Redact values before JSON escaping, including keys embedded in prompts.
      const entry = {
        ...options.requestLog.context,
        send: ++send,
        provider: config.provider,
        timeoutMs,
        body,
      };
      log(
        options.requestLog.label,
        JSON.stringify(entry, (_field, value) =>
          typeof value === "string"
            ? redactCredential(value, config.apiKey)
            : value,
        ),
      );
    }

    const response = await doFetch(endpoint, {
      method: "POST",
      headers: {
        ...config.headers,
        ...(sessionId ? { [config.sessionIdHeader]: sessionId } : {}),
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        // Keep the raw body as the detail below.
      }
      const detail = redactCredential(
        extractErrorMessage(payload) || text.slice(0, 200),
        config.apiKey,
      );
      throw new LlmError("HTTP", `HTTP ${response.status}: ${detail}`, {
        status: response.status,
        detail,
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }

    const parsed = config.stream
      ? await readStreamedResponse(response, onDelta, armTimeout, apis)
      : parseChatCompletion(parseJsonBody(await response.text()));
    const content = parsed.content.trim();
    logResponse(options.responseLog, config, {
      content: parsed.content ?? "",
      finishReason: parsed.finishReason,
      completionTokens: parsed.completionTokens,
      elapsedMs: Date.now() - startedAt,
    });
    if (!content) {
      throw new LlmError("EMPTY", "Model returned an empty message", {
        completion: {
          finishReason: parsed.finishReason,
          completionTokens: parsed.completionTokens,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        },
      });
    }
    return {
      content,
      model: parsed.model || config.model,
      finishReason: parsed.finishReason,
      completionTokens: parsed.completionTokens,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      elapsedMs: Date.now() - startedAt,
      streamed,
    };
  };

  armTimeout();
  try {
    log(
      "request",
      config.provider,
      config.model,
      config.stream ? "stream" : "buffered",
      skipThinking ? "no-thinking" : "",
      `via ${apis?.label ?? "injected fetch"}`,
      controller ? "" : "(no timeout)",
    );
    try {
      return await attempt(skipThinking);
    } catch (error) {
      // Some models cannot turn reasoning off at all. Retry once without the
      // hint instead of failing the translation, and remember the model so the
      // next request goes straight to the working body.
      if (!skipThinking || streamed || !isReasoningMandatory(error)) {
        throw error;
      }
      thinkingMandatory.add(hintKey);
      warn("model requires reasoning, retrying without the hint", config.model);
      return await attempt(false);
    }
  } catch (error) {
    if (error instanceof LlmError) {
      throw error;
    }
    const name = (error as { name?: string })?.name;
    if (name === "AbortError") {
      if (options.signal?.aborted && !timedOut) {
        throw new LlmError("ABORTED", "Request was cancelled");
      }
      throw new LlmError("TIMEOUT", `Request timed out after ${timeoutMs}ms`);
    }
    throw new LlmError(
      "NETWORK",
      (error as Error)?.message || "Network request failed",
      { detail: String(error) },
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export interface ListModelsOptions {
  config: EffectiveProviderConfig;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  /** Overrides `config.timeoutMs`. */
  timeoutMs?: number;
}

/**
 * Read the provider's model list.
 *
 * This is what powers the "fetch models" button in the settings pane: a GET on
 * the preset's `modelsPath` with the same key and extra headers as a chat
 * request. A provider that exposes an open catalogue simply ignores the key.
 * The session header is left out on purpose: a catalogue is not a conversation,
 * and Command Code answers `/models` without a session id (verified against the
 * live endpoint, which serves the list even with an invalid key).
 *
 * ClinePass answers on the shared `/models` and never lists its subscription
 * aliases there, so the result is narrowed to `modelPrefix` and completed from
 * the preset's `fallbackModels`; that also keeps a provider without a catalogue
 * endpoint usable instead of failing the button.
 *
 * Failures are normalized into `LlmError` exactly like `chatCompletion`, so the
 * pane can print one localized message.
 */
export async function fetchModelIds(
  options: ListModelsOptions,
): Promise<string[]> {
  const { config } = options;
  const endpoint = buildModelsEndpoint(config.baseURL, config.modelsPath);
  if (!endpoint) {
    throw new LlmError("NOT_CONFIGURED", "Missing base URL");
  }
  const apis = options.fetchImpl ? null : resolveWebApis();
  const doFetch = options.fetchImpl ?? apis?.fetch ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new LlmError("NETWORK", "fetch is not available in this environment");
  }

  const timeoutMs = options.timeoutMs ?? config.timeoutMs;
  const controller = apis
    ? apis.createAbortController()
    : typeof AbortController === "function"
      ? new AbortController()
      : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...config.headers,
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    const response = await doFetch(endpoint, {
      method: "GET",
      headers,
      signal: controller?.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        // Keep the raw body as the detail below.
      }
      const detail = redactCredential(
        extractErrorMessage(payload) || text.slice(0, 200),
        config.apiKey,
      );
      throw new LlmError("HTTP", `HTTP ${response.status}: ${detail}`, {
        status: response.status,
        detail,
      });
    }
    const listed = parseModelIds(
      parseJsonBody(await response.text()),
      config.requiredEndpoint,
      config.modelType,
    );
    const ids = selectModelIds(
      listed,
      config.modelPrefix,
      config.fallbackModels,
    );
    if (!ids.length) {
      throw new LlmError("EMPTY", "The provider returned no models");
    }
    return ids;
  } catch (error) {
    if (error instanceof LlmError) {
      throw error;
    }
    const name = (error as { name?: string })?.name;
    if (name === "AbortError") {
      throw new LlmError("TIMEOUT", `Request timed out after ${timeoutMs}ms`);
    }
    throw new LlmError(
      "NETWORK",
      (error as Error)?.message || "Network request failed",
      { detail: String(error) },
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
