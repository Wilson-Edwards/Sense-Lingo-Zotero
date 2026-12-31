/**
 * Provider presets.
 *
 * OpenAI, DeepSeek and ClinePass all speak the OpenAI chat-completions
 * protocol, so one client covers them; a preset is a default base URL, a
 * default model and — for gateways that need it — extra request headers plus a
 * header that names the conversation.
 */

export type ProviderId =
  | "openai"
  | "deepseek"
  | "clinepass"
  | "commandcode"
  | "ollama"
  | "opencode"
  | "custom";

/** Request field that turns a model's reasoning phase off. */
export type DisableThinkingMode = "reasoning" | "reasoning_effort";

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  baseURL: string;
  model: string;
  /**
   * Headers every request to this provider must carry. ClinePass uses
   * `X-Response-Format: openai` so non-streaming answers keep the standard
   * `choices[0].message.content` shape instead of the legacy `data` wrapper.
   */
  headers?: Record<string, string>;
  /**
   * Header that has to carry one id per conversation.
   *
   * Command Code rejects `/chat/completions` (and `/responses`, `/messages`)
   * with `400 session_id_required` unless `CommandCode-Session-Id` is set: one
   * stable value per conversation, any printable ASCII up to 256 characters,
   * and a new value for the next conversation. A constant cannot express that,
   * so the value is deliberately not part of `headers` — the client mints one
   * per request (see `createSessionId` in client.ts). `/models` needs none.
   */
  sessionIdHeader?: string;
  /**
   * Path (relative to `baseURL`) of the model list, when the provider does not
   * expose it at the usual `/models`.
   */
  modelsPath?: string;
  /**
   * Endpoint a listed model must serve to be usable here.
   *
   * Command Code's catalogue declares `supported_endpoints` per model, and its
   * Claude ids are `/messages`-only — calling them on `/chat/completions`
   * answers `unsupported_model` — so the list is narrowed to
   * `/chat/completions`.
   */
  requiredEndpoint?: string;
  /**
   * Namespace the `model` field accepts. A catalogue can list ids outside it
   * (ClinePass' `/models` answers with the plain `provider/model` catalogue),
   * so suggestions are filtered down to this prefix.
   */
  modelPrefix?: string;
  /**
   * Only catalogue entries declaring this `type` are offered.
   *
   * OpenCode Go's `/models` mixes chat models with decision and embedding ones
   * (`type: "decision"`, `type: "embedding"`); only `type: "chat"` is callable
   * through the chat-completions API. An entry that declares no `type` is kept.
   */
  modelType?: string;
  /**
   * Ids known to work with a valid key, offered when the catalogue endpoint has
   * nothing inside `modelPrefix`.
   *
   * ClinePass has no endpoint for its subscription models: `/api/v1/models`
   * returns the full pay-as-you-go catalogue and none of the `cline-pass/...`
   * aliases, and `/api/v1/cline-pass/models` is a 404. The list below was
   * verified one slug at a time against a live subscription.
   */
  fallbackModels?: readonly string[];
  /**
   * Whether the gateway accepts a request field that turns the model's
   * reasoning off.
   *
   * Verified against the live Cline and Ollama APIs, which is why only those
   * presets set it: openai.com rejects unknown top-level parameters, and an
   * OpenAI-compatible gateway cannot be probed from here.
   */
  supportsDisableThinking?: boolean;
  /**
   * Field used to skip reasoning, when `supportsDisableThinking` is set.
   *
   * Cline reads `reasoning: { enabled: false }` (the default). Ollama Cloud
   * ignores that object and only honors `reasoning_effort: "none"` — verified
   * against `https://ollama.com/v1`; `"minimal"`, `"low"`, `think: false` and
   * `reasoning: { enabled: false }` all keep reasoning.
   */
  disableThinkingMode?: DisableThinkingMode;
}

/**
 * ClinePass models that answered a real request with a subscription key.
 *
 * The published table is not authoritative — `minimax-m3`, `mimo-v2.6-pro`,
 * `mimo-v2.6-flash` answer `404 model not found`, and `qwen3.7-max` /
 * `qwen3.7-plus` fail provider routing, so they are left out instead of being
 * suggested.
 */
export const CLINE_PASS_MODELS: readonly string[] = [
  "cline-pass/deepseek-v4.1-flash",
  "cline-pass/deepseek-v4.1-flash-1017",
  "cline-pass/deepseek-v4-pro",
  "cline-pass/glm-5.3",
  "cline-pass/glm-5.3-flash",
  "cline-pass/kimi-k3",
  "cline-pass/kimi-k3.1-pro",
  "cline-pass/minimax-m3.1-flash",
  "cline-pass/muse-spark-1.3-contributor",
  "cline-pass/qwen3.8-max",
];

/**
 * Command Code's conversation header.
 *
 * The API checks this one first and only then falls back to the header the
 * surrounding coding agent sends (`X-Claude-Code-Session-Id`, `session-id`,
 * `x-session-affinity`, …), so a plain HTTP client has to set it itself.
 */
export const COMMAND_CODE_SESSION_HEADER = "CommandCode-Session-Id";

/**
 * OpenCode Go's conversation header.
 *
 * Go asks clients to send a stable `x-opencode-session` per conversation so it
 * can optimize routing and prompt caching; one request here is one conversation,
 * so the client mints a fresh value per request.
 */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

/**
 * Whether a base URL points at Command Code, whatever preset was chosen.
 *
 * `custom` accepts any OpenAI-compatible URL, so a user can reach the gateway
 * without picking its preset; the request would then fail with an opaque
 * `400 session_id_required`. Matching the host keeps that setup working. A
 * bare host counts too, because `normalizeBaseURL` completes it to `https://`.
 */
function isCommandCodeBaseURL(baseURL: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:)?(?:\/\/)?(?:[^/?#]*\.)?api\.commandcode\.ai(?:[:/?#]|$)/i.test(
    baseURL.trim(),
  );
}

/** The session header a URL needs, for presets that do not declare one. */
function sessionIdHeaderForBaseURL(baseURL: string): string {
  return isCommandCodeBaseURL(baseURL) ? COMMAND_CODE_SESSION_HEADER : "";
}

/**
 * Whether a base URL points at Ollama Cloud, whatever preset was chosen.
 *
 * `custom` accepts any OpenAI-compatible URL, so a user can reach Ollama
 * without picking its preset; that setup still needs the Ollama-specific
 * no-thinking field (see `disableThinkingMode`). A bare host counts too,
 * because `normalizeBaseURL` completes it to `https://`.
 */
function isOllamaBaseURL(baseURL: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:)?(?:\/\/)?(?:[^/?#]*\.)?ollama\.com(?:[:/?#]|$)/i.test(
    baseURL.trim(),
  );
}

/** The no-thinking request shape a provider + URL supports, or `null`. */
function disableThinkingModeFor(
  provider: ProviderId,
  baseURL: string,
): DisableThinkingMode | null {
  const preset = PROVIDERS[provider];
  if (preset.supportsDisableThinking) {
    return preset.disableThinkingMode ?? "reasoning";
  }
  return isOllamaBaseURL(baseURL) ? "reasoning_effort" : null;
}

export const PROVIDERS: Record<ProviderId, ProviderPreset> = {
  openai: {
    id: "openai",
    label: "OpenAI",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  clinepass: {
    id: "clinepass",
    label: "ClinePass",
    baseURL: "https://api.cline.bot/api/v1",
    // Flash models keep translation latency low; any `cline-pass/...` slug from
    // the subscription works, and the settings pane offers the ones we could
    // confirm against a live key.
    model: "cline-pass/deepseek-v4.1-flash",
    headers: { "X-Response-Format": "openai" },
    // The Cline API exposes one shared catalogue; `/cline-pass/models` does not
    // exist, so the subscription aliases come from `CLINE_PASS_MODELS`.
    modelsPath: "/models",
    modelPrefix: "cline-pass/",
    fallbackModels: CLINE_PASS_MODELS,
    // `reasoning: { enabled: false }` really stops the thinking phase for the
    // Qwen and Kimi slugs; DeepSeek and GLM keep thinking regardless, and a
    // reasoning-mandatory model is retried without the hint (see client.ts).
    supportsDisableThinking: true,
  },
  commandcode: {
    id: "commandcode",
    label: "Command Code",
    baseURL: "https://api.commandcode.ai/provider/v1",
    // The `-fast` alias is the non-reasoning variant: measured against the live
    // gateway, `deepseek-v4-flash` spends 800-3300 characters on reasoning
    // before the answer (~6.5 s, and an empty `content` once the budget runs
    // out), while `deepseek-v4-flash-fast` answers in ~1.1 s with no reasoning
    // tokens at all. `deepseek-v4.1-flash` and the plain `-flash` ids are
    // reasoning models, so they are a poor default for translation.
    model: "deepseek/deepseek-v4-flash-fast",
    // The shared catalogue also lists Claude ids that only answer on
    // `/messages`; keep the dropdown to what this client can call.
    requiredEndpoint: "/chat/completions",
    // A chat request without a conversation id is refused with
    // `400 session_id_required` (and not billed); the client fills this in.
    sessionIdHeader: COMMAND_CODE_SESSION_HEADER,
    // The endpoint answers in OpenAI's chat-completions shape, but
    // `reasoning: { enabled: false }` (and `reasoning.effort: "minimal"`) is
    // accepted and then ignored — reasoning tokens stay identical — so the
    // "disable thinking" switch is left unsupported here.
  },
  ollama: {
    id: "ollama",
    label: "Ollama",
    baseURL: "https://ollama.com/v1",
    model: "deepseek-v4.1-flash",
    // Ollama Cloud's `deepseek-v4.1-flash` reasons by default and spends hundreds
    // of completion tokens per request before the three-line answer. Only
    // `reasoning_effort: "none"` turns that off on the OpenAI-compatible route.
    supportsDisableThinking: true,
    disableThinkingMode: "reasoning_effort",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode Go",
    // Go models also answer through the other translated APIs, but the OpenAI
    // chat-completions route is the one this client speaks.
    baseURL: "https://opencode.ai/inference/go/openai/v1",
    model: "deepseek-v4.1-flash",
    sessionIdHeader: OPENCODE_SESSION_HEADER,
    modelType: "chat",
  },
  custom: {
    id: "custom",
    label: "Custom (OpenAI compatible)",
    baseURL: "",
    model: "",
  },
};

export const PROVIDER_IDS: ProviderId[] = [
  "openai",
  "deepseek",
  "clinepass",
  "commandcode",
  "ollama",
  "opencode",
  "custom",
];

export function normalizeProviderId(raw: unknown): ProviderId {
  return raw === "deepseek" ||
    raw === "clinepass" ||
    raw === "commandcode" ||
    raw === "ollama" ||
    raw === "opencode" ||
    raw === "custom"
    ? raw
    : "openai";
}

/**
 * Parse a pref value that is allowed to mean "nothing chosen yet".
 *
 * `normalizeProviderId` has to answer a concrete provider (the pipeline always
 * needs one), so it turns anything unknown into `openai`. A scope that can be
 * *off* — the preprocessing provider follows the translation one by default —
 * needs the distinction, hence this nullable variant.
 */
export function parseProviderId(raw: unknown): ProviderId | null {
  return typeof raw === "string" &&
    (PROVIDER_IDS as readonly string[]).includes(raw)
    ? (raw as ProviderId)
    : null;
}

/**
 * Turn a listed model id into something usable in the `model` field.
 *
 * ClinePass documents full `cline-pass/<slug>` ids; a list that returns a bare
 * slug is completed with the prefix so the request does not fail.
 */
export function normalizeModelId(provider: ProviderId, raw: string): string {
  const id = raw.trim();
  if (provider === "clinepass" && id && !id.includes("/")) {
    return `cline-pass/${id}`;
  }
  return id;
}

/**
 * Models the settings pane can offer before any request is made.
 *
 * Only presets that ship a verified list have one (ClinePass); everything else
 * is discovered from `GET {baseURL}/models`.
 */
export function presetModelIds(provider: ProviderId): string[] {
  return (PROVIDERS[provider].fallbackModels ?? []).map((id) =>
    normalizeModelId(provider, id),
  );
}

/**
 * Values for the settings pane's model dropdown.
 *
 * The first entry is the empty string, meaning "use the preset model" (which is
 * what a blank `model` pref does). The offered ids follow, de-duplicated, and a
 * model typed by hand is appended so the dropdown always reflects the field.
 */
export function modelChoices(
  ids: readonly string[],
  current: string,
): string[] {
  const value = current.trim();
  const choices = ["", ...new Set(ids.filter((id) => id !== ""))];
  if (value && !choices.includes(value)) {
    choices.push(value);
  }
  return choices;
}

export interface ProviderPrefsInput {
  provider?: unknown;
  apiKey?: string;
  baseURL?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  stream?: boolean;
  /** Ask the gateway to skip the reasoning phase; only supported presets act on it. */
  disableThinking?: boolean;
}

export interface EffectiveProviderConfig {
  provider: ProviderId;
  apiKey: string;
  baseURL: string;
  model: string;
  /** Extra headers the preset needs on every request (e.g. ClinePass). */
  headers: Record<string, string>;
  /**
   * Header that must carry a per-conversation id, or `""` when this endpoint
   * does not need one. The client generates the value per request.
   */
  sessionIdHeader: string;
  /** Path of the model list relative to `baseURL`, e.g. `/models`. */
  modelsPath: string;
  /** Endpoint a listed model must serve, or `""` to keep the whole list. */
  requiredEndpoint: string;
  /** Only ids with this prefix are usable, e.g. `cline-pass/`. */
  modelPrefix: string;
  /** Only catalogue entries declaring this `type` are kept, or `""` for all. */
  modelType: string;
  /** Ids to offer when the catalogue has nothing inside `modelPrefix`. */
  fallbackModels: readonly string[];
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  /** Ask the provider to stream the answer chunk by chunk. */
  stream: boolean;
  /**
   * Ask the gateway to skip the reasoning phase. Always `false` for a provider
   * that does not accept a no-thinking field, so the request can never break a
   * provider that would reject it.
   */
  disableThinking: boolean;
  /**
   * Request field used when `disableThinking` is on. Meaningless while it is
   * off, so the default stays the historical `reasoning` shape.
   */
  disableThinkingMode: DisableThinkingMode;
}

/**
 * Merge user prefs with the preset. Empty `baseURL` / `model` fall back to the
 * preset values, which keeps the settings pane usable: switch provider, leave
 * the URL blank, and it still works.
 */
export function resolveProviderConfig(
  input: ProviderPrefsInput,
): EffectiveProviderConfig {
  const provider = normalizeProviderId(input.provider);
  const preset = PROVIDERS[provider];
  const baseURL = (input.baseURL ?? "").trim() || preset.baseURL;
  const model = (input.model ?? "").trim() || preset.model;
  const disableThinkingMode = disableThinkingModeFor(provider, baseURL);
  return {
    provider,
    apiKey: (input.apiKey ?? "").trim(),
    baseURL,
    model,
    headers: { ...(preset.headers ?? {}) },
    sessionIdHeader:
      preset.sessionIdHeader ?? sessionIdHeaderForBaseURL(baseURL),
    modelsPath: preset.modelsPath ?? "/models",
    requiredEndpoint: preset.requiredEndpoint ?? "",
    modelPrefix: preset.modelPrefix ?? "",
    modelType: preset.modelType ?? "",
    fallbackModels: preset.fallbackModels ?? [],
    temperature:
      typeof input.temperature === "number" &&
      Number.isFinite(input.temperature)
        ? input.temperature
        : 0.3,
    maxTokens:
      typeof input.maxTokens === "number" && input.maxTokens > 0
        ? Math.floor(input.maxTokens)
        : 1024,
    timeoutMs:
      typeof input.timeoutMs === "number" && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : 30000,
    stream: input.stream !== false,
    disableThinking:
      disableThinkingMode !== null && input.disableThinking !== false,
    disableThinkingMode: disableThinkingMode ?? "reasoning",
  };
}

/** Whether the settings pane can offer the "disable thinking" switch here. */
export function canDisableThinking(
  provider: ProviderId,
  baseURL = "",
): boolean {
  const resolvedBaseURL = baseURL.trim() || PROVIDERS[provider].baseURL;
  return disableThinkingModeFor(provider, resolvedBaseURL) !== null;
}

/** Settings of a scope that may borrow another scope's provider. */
export interface ProviderOverrideInput {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  /** Raw "disable thinking" toggle; the preset decides whether it is honored. */
  disableThinking?: boolean;
}

/**
 * Effective config of a scope that can reuse the main provider.
 *
 * An empty or unknown `ownProvider` means "follow the other scope", which is
 * why preprocessing keeps working for users who configured only one key.
 * Picking a provider resolves its own key / URL / model against that preset,
 * while the request-shape knobs (temperature, max tokens, timeout, stream) stay
 * shared with the fallback so the two scopes behave the same way.
 */
export function resolveProviderOverride(
  fallback: EffectiveProviderConfig,
  ownProvider: unknown,
  own: ProviderOverrideInput = {},
): EffectiveProviderConfig {
  const provider = parseProviderId(ownProvider);
  if (!provider) {
    return fallback;
  }
  return resolveProviderConfig({
    provider,
    apiKey: own.apiKey,
    baseURL: own.baseURL,
    model: own.model,
    temperature: fallback.temperature,
    maxTokens: fallback.maxTokens,
    timeoutMs: fallback.timeoutMs,
    stream: fallback.stream,
    disableThinking: own.disableThinking,
  });
}

/** A key is required for every provider, `custom` included. */
export function isConfigured(config: EffectiveProviderConfig): boolean {
  return Boolean(config.apiKey && config.baseURL && config.model);
}

/** The fields that belong to one provider rather than to the plugin. */
export const PROVIDER_FIELD_KEYS = ["apiKey", "baseURL", "model"] as const;

export interface ProviderCredentialValues {
  apiKey: string;
  baseURL: string;
  model: string;
}

/** Saved values per provider, keyed by provider id. */
export type ProviderCredentials = Partial<
  Record<ProviderId, ProviderCredentialValues>
>;

export const EMPTY_PROVIDER_CREDENTIALS: ProviderCredentialValues = {
  apiKey: "",
  baseURL: "",
  model: "",
};

function normalizeCredentialValues(value: unknown): ProviderCredentialValues {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
    baseURL: typeof raw.baseURL === "string" ? raw.baseURL : "",
    model: typeof raw.model === "string" ? raw.model : "",
  };
}

/** Blank fields mean "use the preset", so an all-blank entry is not worth keeping. */
function hasCredentialValues(values: ProviderCredentialValues): boolean {
  return PROVIDER_FIELD_KEYS.some((key) => values[key].trim() !== "");
}

/**
 * Read the `providerConfigs` pref.
 *
 * Stored as JSON for the same reason as `promptProfiles`: pref values are
 * limited to int/bool/string, and we need one record per provider. Anything
 * malformed is dropped instead of breaking the settings pane.
 */
export function parseProviderCredentials(
  raw: string | null | undefined,
): ProviderCredentials {
  if (!raw || !raw.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const credentials: ProviderCredentials = {};
  for (const id of PROVIDER_IDS) {
    if (!(id in record)) {
      continue;
    }
    const values = normalizeCredentialValues(record[id]);
    if (hasCredentialValues(values)) {
      credentials[id] = values;
    }
  }
  return credentials;
}

/** Serialize for storage; empty records are omitted, an empty map becomes "". */
export function serializeProviderCredentials(
  credentials: ProviderCredentials,
): string {
  const cleaned: ProviderCredentials = {};
  for (const id of PROVIDER_IDS) {
    const values = credentials[id];
    if (values && hasCredentialValues(values)) {
      cleaned[id] = normalizeCredentialValues(values);
    }
  }
  return Object.keys(cleaned).length ? JSON.stringify(cleaned) : "";
}

export interface ProviderSwitchResult {
  credentials: ProviderCredentials;
  /** Values the settings pane should show for `to`. */
  values: ProviderCredentialValues;
}

/**
 * Store one provider's active values under its own id (or drop the entry when
 * every field was cleared). Returns a new map, the input is not mutated.
 */
export function parkProviderCredentials(
  credentials: ProviderCredentials,
  from: ProviderId,
  active: ProviderCredentialValues,
): ProviderCredentials {
  const parked: ProviderCredentials = { ...credentials };
  const current = normalizeCredentialValues(active);
  if (hasCredentialValues(current)) {
    parked[from] = current;
  } else {
    delete parked[from];
  }
  return parked;
}

/**
 * Park the active values under `from` and load the saved values of `to`.
 *
 * Switching presets must not leak one provider's key / URL / model into the
 * other, but the pipeline always reads the flat prefs, so the pane keeps those
 * in sync with `providerConfigs` on every switch.
 */
export function switchProviderCredentials(
  credentials: ProviderCredentials,
  from: ProviderId,
  to: ProviderId,
  active: ProviderCredentialValues,
): ProviderSwitchResult {
  if (from === to) {
    return { credentials, values: { ...active } };
  }
  const parked = parkProviderCredentials(credentials, from, active);
  return {
    credentials: parked,
    values: { ...(parked[to] ?? EMPTY_PROVIDER_CREDENTIALS) },
  };
}
