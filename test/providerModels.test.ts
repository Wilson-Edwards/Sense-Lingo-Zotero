import { describe, expect, it, vi } from "vitest";

import {
  buildModelsEndpoint,
  chatCompletion,
  fetchModelIds,
  parseModelIds,
  resetThinkingSupportCache,
  selectModelIds,
} from "../src/modules/llm/client";
import {
  CLINE_PASS_MODELS,
  COMMAND_CODE_SESSION_HEADER,
  OPENCODE_SESSION_HEADER,
  PROVIDERS,
  canDisableThinking,
  modelChoices,
  normalizeModelId,
  normalizeProviderId,
  presetModelIds,
  resolveProviderConfig,
} from "../src/modules/llm/providers";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("clinepass preset", () => {
  it("uses the Cline API base URL and a ClinePass model", () => {
    const resolved = resolveProviderConfig({ provider: "clinepass" });
    expect(resolved.baseURL).toBe("https://api.cline.bot/api/v1");
    expect(resolved.model).toBe("cline-pass/deepseek-v4.1-flash");
    // `/cline-pass/models` does not exist on api.cline.bot (404); the shared
    // catalogue is the only model list the API exposes.
    expect(resolved.modelsPath).toBe("/models");
    expect(resolved.modelPrefix).toBe("cline-pass/");
    expect(resolved.fallbackModels).toEqual(CLINE_PASS_MODELS);
  });

  it("adds X-Response-Format: openai to every request", () => {
    const resolved = resolveProviderConfig({ provider: "clinepass" });
    expect(resolved.headers).toEqual({ "X-Response-Format": "openai" });
    expect(PROVIDERS.clinepass.headers).toEqual({
      "X-Response-Format": "openai",
    });
  });

  it("sends the preset header with a chat completion", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages: [{ role: "user", content: "hello" }],
      config: {
        ...resolveProviderConfig({ provider: "clinepass", apiKey: "k" }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.cline.bot/api/v1/chat/completions");
    expect((init.headers as Record<string, string>)["X-Response-Format"]).toBe(
      "openai",
    );
  });

  it("does not leak headers into other presets", () => {
    expect(resolveProviderConfig({ provider: "openai" }).headers).toEqual({});
    expect(resolveProviderConfig({ provider: "deepseek" }).headers).toEqual({});
  });

  it("normalizes the provider id", () => {
    expect(normalizeProviderId("clinepass")).toBe("clinepass");
  });
});

describe("commandcode preset", () => {
  it("uses the Command Code API base URL and a model from its catalogue", () => {
    const resolved = resolveProviderConfig({ provider: "commandcode" });
    expect(resolved.baseURL).toBe("https://api.commandcode.ai/provider/v1");
    expect(resolved.model).toBe("deepseek/deepseek-v4-flash-fast");
    // The gateway lists its whole catalogue at `/models`; ids need no prefix
    // and nothing is baked in.
    expect(resolved.modelsPath).toBe("/models");
    expect(resolved.requiredEndpoint).toBe("/chat/completions");
    expect(resolved.modelPrefix).toBe("");
    expect(resolved.fallbackModels).toEqual([]);
  });

  it("adds no extra headers and leaves the thinking switch inert", () => {
    const resolved = resolveProviderConfig({
      provider: "commandcode",
      disableThinking: true,
    });
    expect(resolved.headers).toEqual({});
    // The gateway accepts `reasoning: { enabled: false }` and ignores it, so
    // the field must not be sent.
    expect(resolved.disableThinking).toBe(false);
    expect(canDisableThinking("commandcode")).toBe(false);
  });

  it("normalizes the provider id", () => {
    expect(normalizeProviderId("commandcode")).toBe("commandcode");
  });

  it("declares the session header the gateway requires", () => {
    const resolved = resolveProviderConfig({ provider: "commandcode" });
    // Without it the gateway answers `400 session_id_required`.
    expect(resolved.sessionIdHeader).toBe(COMMAND_CODE_SESSION_HEADER);
    expect(resolved.headers).toEqual({});
  });

  it("sends a conversation id with a chat completion", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages: [{ role: "user", content: "hello" }],
      config: {
        ...resolveProviderConfig({ provider: "commandcode", apiKey: "k" }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    const sessionId = (init.headers as Record<string, string>)[
      COMMAND_CODE_SESSION_HEADER
    ];
    // Printable ASCII, at most 256 characters.
    expect(sessionId).toMatch(/^[\x20-\x7e]{1,256}$/);
  });

  it("keeps the header when a custom URL points at the gateway", () => {
    const base = {
      provider: "custom",
      apiKey: "k",
      model: "deepseek/deepseek-v4-flash-fast",
    };
    // Reaching Command Code through the Custom preset must not lose the id.
    for (const baseURL of [
      "https://api.commandcode.ai/provider/v1",
      "https://api.commandcode.ai",
      "api.commandcode.ai/provider/v1",
    ]) {
      expect(resolveProviderConfig({ ...base, baseURL }).sessionIdHeader).toBe(
        COMMAND_CODE_SESSION_HEADER,
      );
    }
    // Any other host stays silent, and a look-alike host is not the gateway.
    for (const baseURL of [
      "https://api.example.com/v1",
      "https://api.commandcode.ai.evil.com/v1",
      "https://evil.com/api.commandcode.ai",
    ]) {
      expect(resolveProviderConfig({ ...base, baseURL }).sessionIdHeader).toBe(
        "",
      );
    }
  });

  it("leaves the model list out of the session requirement", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ object: "list", data: [{ id: "deepseek/deepseek-v4" }] }),
    );
    await fetchModelIds({
      config: resolveProviderConfig({ provider: "commandcode", apiKey: "k" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(
      (init.headers as Record<string, string>)[COMMAND_CODE_SESSION_HEADER],
    ).toBeUndefined();
  });

  it("fetches the catalogue and drops /messages-only models", async () => {
    // What api.commandcode.ai actually answers: Claude ids are `/messages`-only
    // and reject chat completions with `unsupported_model`.
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        object: "list",
        data: [
          {
            id: "claude-sonnet-5",
            supported_endpoints: ["/messages"],
          },
          {
            id: "deepseek/deepseek-v4-flash",
            supported_endpoints: ["/chat/completions", "/responses"],
          },
          { id: "google/gemini-4-neon" },
        ],
      }),
    );
    const ids = await fetchModelIds({
      config: resolveProviderConfig({ provider: "commandcode", apiKey: "k" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ids).toEqual(["deepseek/deepseek-v4-flash", "google/gemini-4-neon"]);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.commandcode.ai/provider/v1/models");
  });
});

describe("ollama preset", () => {
  it("uses the Ollama cloud base URL and its default model", () => {
    const resolved = resolveProviderConfig({ provider: "ollama" });
    expect(resolved.baseURL).toBe("https://ollama.com/v1");
    expect(resolved.model).toBe("deepseek-v4.1-flash");
    expect(resolved.modelsPath).toBe("/models");
    expect(resolved.headers).toEqual({});
    expect(resolved.disableThinking).toBe(true);
    expect(resolved.disableThinkingMode).toBe("reasoning_effort");
  });

  it("turns thinking off through reasoning_effort: none", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages: [{ role: "user", content: "hello" }],
      config: {
        ...resolveProviderConfig({ provider: "ollama", apiKey: "k" }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    const body = JSON.parse(String(init.body));
    expect(body.reasoning_effort).toBe("none");
    // Ollama ignores the Cline-shaped object, so it must not be sent.
    expect(body.reasoning).toBeUndefined();
  });

  it("keeps the explicit off switch inert", () => {
    const resolved = resolveProviderConfig({
      provider: "ollama",
      disableThinking: false,
    });
    expect(resolved.disableThinking).toBe(false);
  });

  it("normalizes the provider id", () => {
    expect(normalizeProviderId("ollama")).toBe("ollama");
  });

  it("sends a Bearer chat completion to ollama.com", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages: [{ role: "user", content: "hello" }],
      config: {
        ...resolveProviderConfig({ provider: "ollama", apiKey: "k" }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://ollama.com/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer k",
    );
  });

  it("recognizes ollama.com through the custom preset", () => {
    const base = { provider: "custom", apiKey: "k", model: "m" };
    for (const baseURL of [
      "https://ollama.com/v1/chat/completions",
      "https://ollama.com",
      "ollama.com/v1",
    ]) {
      const resolved = resolveProviderConfig({ ...base, baseURL });
      expect(resolved.disableThinking).toBe(true);
      expect(resolved.disableThinkingMode).toBe("reasoning_effort");
      expect(canDisableThinking("custom", baseURL)).toBe(true);
    }
    // Any other host stays inert, and a look-alike host is not Ollama.
    for (const baseURL of [
      "https://api.example.com/v1",
      "https://ollama.com.evil.com/v1",
      "https://evil.com/ollama.com",
    ]) {
      const resolved = resolveProviderConfig({ ...base, baseURL });
      expect(resolved.disableThinking).toBe(false);
      expect(canDisableThinking("custom", baseURL)).toBe(false);
    }
  });
});

describe("opencode preset", () => {
  it("uses the OpenCode Go base URL and its default model", () => {
    const resolved = resolveProviderConfig({ provider: "opencode" });
    expect(resolved.baseURL).toBe("https://opencode.ai/inference/go/openai/v1");
    expect(resolved.model).toBe("deepseek-v4.1-flash");
    expect(resolved.modelsPath).toBe("/models");
    expect(resolved.modelType).toBe("chat");
    expect(resolved.headers).toEqual({});
    expect(resolved.disableThinking).toBe(false);
  });

  it("declares the session header Go asks for", () => {
    const resolved = resolveProviderConfig({ provider: "opencode" });
    expect(resolved.sessionIdHeader).toBe(OPENCODE_SESSION_HEADER);
    expect(OPENCODE_SESSION_HEADER).toBe("x-opencode-session");
  });

  it("sends a conversation id with a chat completion", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages: [{ role: "user", content: "hello" }],
      config: {
        ...resolveProviderConfig({ provider: "opencode", apiKey: "k" }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
    const sessionId = (init.headers as Record<string, string>)[
      OPENCODE_SESSION_HEADER
    ];
    expect(sessionId).toMatch(/^[\x20-\x7e]{1,256}$/);
  });

  it("keeps only chat entries from the Go catalogue", async () => {
    // What opencode.ai/inference/go answers: chat models alongside decision
    // and embedding entries that cannot be called on chat completions.
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        object: "list",
        data: [
          { id: "deepseek-v4.1-flash", type: "chat" },
          { id: "jev-1.14", type: "decision" },
          { id: "text-embedding-3-small", type: "embedding" },
          { id: "no-type-declared" },
        ],
      }),
    );
    const ids = await fetchModelIds({
      config: resolveProviderConfig({ provider: "opencode", apiKey: "k" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ids).toEqual(["deepseek-v4.1-flash", "no-type-declared"]);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://opencode.ai/inference/go/openai/v1/models");
  });

  it("normalizes the provider id", () => {
    expect(normalizeProviderId("opencode")).toBe("opencode");
  });
});

describe("presetModelIds", () => {
  it("offers the verified ClinePass models in the settings pane", () => {
    const ids = presetModelIds("clinepass");
    expect(ids).toEqual([...CLINE_PASS_MODELS]);
    expect(ids).toContain("cline-pass/deepseek-v4.1-flash");
    // Slugs that answer 404 / fail provider routing must never be suggested.
    for (const dead of [
      "cline-pass/minimax-m3",
      "cline-pass/mimo-v2.6-pro",
      "cline-pass/mimo-v2.6-flash",
      "cline-pass/qwen3.7-max",
      "cline-pass/qwen3.7-plus",
    ]) {
      expect(ids).not.toContain(dead);
    }
  });

  it("has nothing to offer for presets without a bundled list", () => {
    expect(presetModelIds("openai")).toEqual([]);
    expect(presetModelIds("deepseek")).toEqual([]);
    expect(presetModelIds("custom")).toEqual([]);
  });
});

describe("modelChoices", () => {
  it('starts with the empty value that means "use the preset"', () => {
    expect(modelChoices([], "")).toEqual([""]);
    expect(modelChoices(["cline-pass/glm-5.3"], "")).toEqual([
      "",
      "cline-pass/glm-5.3",
    ]);
  });

  it("appends a hand-typed model so the dropdown can show it", () => {
    expect(
      modelChoices(["cline-pass/glm-5.3"], "cline-pass/custom-thing"),
    ).toEqual(["", "cline-pass/glm-5.3", "cline-pass/custom-thing"]);
  });

  it("does not duplicate a listed or blank value", () => {
    expect(modelChoices(["a", "a"], "a")).toEqual(["", "a"]);
    expect(modelChoices(["a", ""], "  ")).toEqual(["", "a"]);
  });
});

describe("disableThinking", () => {
  it("defaults to on for ClinePass and off for presets that reject the field", () => {
    expect(
      resolveProviderConfig({ provider: "clinepass" }).disableThinking,
    ).toBe(true);
    expect(
      resolveProviderConfig({ provider: "clinepass", disableThinking: false })
        .disableThinking,
    ).toBe(false);
    // openai.com rejects unknown top-level parameters, so the flag is inert.
    expect(
      resolveProviderConfig({ provider: "openai", disableThinking: true })
        .disableThinking,
    ).toBe(false);
    expect(resolveProviderConfig({ provider: "custom" }).disableThinking).toBe(
      false,
    );
    expect(resolveProviderConfig({ provider: "ollama" }).disableThinking).toBe(
      true,
    );
    expect(
      resolveProviderConfig({
        provider: "custom",
        baseURL: "https://ollama.com/v1",
      }).disableThinking,
    ).toBe(true);
  });

  it("exposes which presets support the switch", () => {
    expect(canDisableThinking("clinepass")).toBe(true);
    expect(canDisableThinking("ollama")).toBe(true);
    expect(canDisableThinking("openai")).toBe(false);
    expect(canDisableThinking("deepseek")).toBe(false);
    expect(canDisableThinking("custom")).toBe(false);
    expect(canDisableThinking("custom", "https://ollama.com/v1")).toBe(true);
  });
});

describe("normalizeModelId", () => {
  it("qualifies a bare ClinePass slug", () => {
    expect(normalizeModelId("clinepass", "glm-5.3-flash")).toBe(
      "cline-pass/glm-5.3-flash",
    );
  });

  it("keeps an already qualified id", () => {
    expect(normalizeModelId("clinepass", "cline-pass/glm-5.3")).toBe(
      "cline-pass/glm-5.3",
    );
  });

  it("leaves other providers alone", () => {
    expect(normalizeModelId("openai", "gpt-4o-mini")).toBe("gpt-4o-mini");
  });
});

describe("buildModelsEndpoint", () => {
  it("defaults to /models", () => {
    expect(buildModelsEndpoint("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/models",
    );
  });

  it("honours a custom path", () => {
    expect(buildModelsEndpoint("https://api.cline.bot/api/v1", "/models")).toBe(
      "https://api.cline.bot/api/v1/models",
    );
  });

  it("does not duplicate an existing suffix", () => {
    expect(
      buildModelsEndpoint("https://api.cline.bot/api/v1/models", "/models"),
    ).toBe("https://api.cline.bot/api/v1/models");
  });

  it("returns an empty string without a base URL", () => {
    expect(buildModelsEndpoint("")).toBe("");
  });
});

describe("parseModelIds", () => {
  it("reads the OpenAI list shape", () => {
    expect(
      parseModelIds({
        object: "list",
        data: [
          { id: "cline-pass/glm-5.3", object: "model" },
          { id: "cline-pass/kimi-k3" },
        ],
      }),
    ).toEqual(["cline-pass/glm-5.3", "cline-pass/kimi-k3"]);
  });

  it("filters by declared endpoint but keeps undeclared ids", () => {
    const payload = {
      data: [
        { id: "messages-only", supported_endpoints: ["/messages"] },
        {
          id: "chat-model",
          supported_endpoints: ["/chat/completions", "/responses"],
        },
        { id: "no-metadata" },
      ],
    };
    expect(parseModelIds(payload, "/chat/completions")).toEqual([
      "chat-model",
      "no-metadata",
    ]);
    // Without a required endpoint the whole list is kept.
    expect(parseModelIds(payload)).toEqual([
      "messages-only",
      "chat-model",
      "no-metadata",
    ]);
  });

  it("filters by declared model type but keeps undeclared ids", () => {
    const payload = {
      data: [
        { id: "chat-model", type: "chat" },
        { id: "embedding-model", type: "embedding" },
        { id: "decision-model", type: "decision" },
        { id: "no-type" },
      ],
    };
    expect(parseModelIds(payload, "", "chat")).toEqual([
      "chat-model",
      "no-type",
    ]);
    expect(parseModelIds(payload)).toEqual([
      "chat-model",
      "embedding-model",
      "decision-model",
      "no-type",
    ]);
  });

  it("reads a bare array of ids", () => {
    expect(parseModelIds(["a", "b"])).toEqual(["a", "b"]);
  });

  it("reads a models wrapper and drops duplicates", () => {
    expect(
      parseModelIds({ models: [{ model: "a" }, { slug: "a" }, { name: "b" }] }),
    ).toEqual(["a", "b"]);
  });

  it("reads a map keyed by model id", () => {
    expect(
      parseModelIds({
        success: true,
        "cline-pass/a": { name: "A" },
        "cline-pass/b": { name: "B" },
      }),
    ).toEqual(["cline-pass/a", "cline-pass/b"]);
  });

  it("ignores payloads without ids", () => {
    expect(parseModelIds({ success: true })).toEqual([]);
    expect(parseModelIds(null)).toEqual([]);
    expect(parseModelIds("nope")).toEqual([]);
  });
});

describe("selectModelIds", () => {
  it("keeps the whole catalogue when the preset has no namespace", () => {
    expect(selectModelIds(["a", "b"], "", [])).toEqual(["a", "b"]);
  });

  it("drops ids outside the namespace", () => {
    expect(
      selectModelIds(
        ["cline-pass/glm-5.3", "qwen/qwen3.7-plus"],
        "cline-pass/",
        [],
      ),
    ).toEqual(["cline-pass/glm-5.3"]);
  });

  it("falls back to the preset list when everything is filtered out", () => {
    expect(
      selectModelIds(["qwen/qwen3.7-plus"], "cline-pass/", [
        "cline-pass/glm-5.3",
      ]),
    ).toEqual(["cline-pass/glm-5.3"]);
  });

  it("merges listed and preset ids without duplicates", () => {
    expect(
      selectModelIds(["cline-pass/glm-5.3"], "cline-pass/", [
        "cline-pass/glm-5.3",
        "cline-pass/kimi-k3",
      ]),
    ).toEqual(["cline-pass/glm-5.3", "cline-pass/kimi-k3"]);
  });
});

describe("fetchModelIds", () => {
  it("GETs the preset model path with auth and preset headers", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        data: [{ id: "cline-pass/glm-5.3" }, { id: "cline-pass/kimi-k3" }],
      }),
    );
    const ids = await fetchModelIds({
      config: resolveProviderConfig({ provider: "clinepass", apiKey: "k" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ids).toEqual([
      ...new Set([
        "cline-pass/glm-5.3",
        "cline-pass/kimi-k3",
        ...CLINE_PASS_MODELS,
      ]),
    ]);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.cline.bot/api/v1/models");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer k");
    expect(headers["X-Response-Format"]).toBe("openai");
  });

  it("offers the ClinePass aliases when the catalogue has none", async () => {
    // What api.cline.bot actually answers: the pay-as-you-go catalogue, with no
    // `cline-pass/...` entry anywhere.
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        object: "list",
        data: [{ id: "qwen/qwen3.7-plus" }, { id: "openai/gpt-6.2-astra" }],
      }),
    );
    const ids = await fetchModelIds({
      config: resolveProviderConfig({ provider: "clinepass", apiKey: "k" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ids).toEqual([...CLINE_PASS_MODELS]);
    expect(ids.every((id) => id.startsWith("cline-pass/"))).toBe(true);
  });

  it("keeps the API error message", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: "Unauthorized: re-authenticate" }, 401),
    );
    await expect(
      fetchModelIds({
        config: resolveProviderConfig({ provider: "clinepass", apiKey: "k" }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      code: "HTTP",
      status: 401,
      detail: "Unauthorized: re-authenticate",
    });
  });

  it("rejects an empty catalogue", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [] }));
    await expect(
      fetchModelIds({
        config: resolveProviderConfig({ provider: "openai", apiKey: "k" }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "EMPTY" });
  });

  it("refuses to run without a base URL", async () => {
    const fetchImpl = vi.fn();
    await expect(
      fetchModelIds({
        config: resolveProviderConfig({ provider: "custom", apiKey: "k" }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
