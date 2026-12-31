import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LlmError,
  chatCompletion,
  createSessionId,
  resetThinkingSupportCache,
} from "../src/modules/llm/client";
import {
  COMMAND_CODE_SESSION_HEADER,
  isConfigured,
  normalizeProviderId,
  resolveProviderConfig,
} from "../src/modules/llm/providers";

const config = {
  ...resolveProviderConfig({
    provider: "openai",
    apiKey: "sk-test",
    model: "",
    baseURL: "",
  }),
  // This suite covers the non-streaming path; streaming has its own tests.
  stream: false,
};

const messages = [
  { role: "system" as const, content: "sys" },
  { role: "user" as const, content: "usr" },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("disableThinking in requests", () => {
  const clineConfig = {
    ...resolveProviderConfig({
      provider: "clinepass",
      apiKey: "sk-test",
    }),
    stream: false,
  };

  it("adds reasoning.enabled=false when the box is on (default)", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages,
      config: clineConfig,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    const body = JSON.parse(String(init.body));
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.model).toBe("cline-pass/deepseek-v4.1-flash");
  });

  it("omits the field when the box is off", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages,
      config: {
        ...resolveProviderConfig({
          provider: "clinepass",
          apiKey: "sk-test",
          disableThinking: false,
        }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body)).reasoning).toBeUndefined();
  });

  it("never sends the field to a preset that would reject it", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages,
      config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body)).reasoning).toBeUndefined();
  });

  it("uses reasoning_effort: none for an Ollama endpoint", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages,
      config: {
        ...resolveProviderConfig({
          provider: "custom",
          apiKey: "sk-test",
          baseURL: "https://ollama.com/v1",
          model: "deepseek-v4.1-flash",
        }),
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
    expect(body.reasoning).toBeUndefined();

    const off = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages,
      config: {
        ...resolveProviderConfig({
          provider: "custom",
          apiKey: "sk-test",
          baseURL: "https://ollama.com/v1",
          model: "deepseek-v4.1-flash",
          disableThinking: false,
        }),
        stream: false,
      },
      fetchImpl: off as unknown as typeof fetch,
    });
    const [, offInit] = off.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(offInit.body)).reasoning_effort).toBeUndefined();
  });

  it("retries without the hint when the model mandates reasoning", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error:
              "inference request failed: failed to invoke model 'meta/muse-spark': " +
              'request failed with status 400: {"error":{"message":"Reasoning is mandatory for this endpoint and cannot be disabled."}}',
          },
          500,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: "译文" } }] }),
      );
    const museConfig = {
      ...resolveProviderConfig({
        provider: "clinepass",
        apiKey: "sk-test",
        model: "cline-pass/muse-spark-1.3-contributor",
      }),
      stream: false,
    };

    const result = await chatCompletion({
      messages,
      config: museConfig,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.content).toBe("译文");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const second = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(String(second[1].body)).reasoning).toBeUndefined();

    // The model is remembered, so the next request skips the doomed attempt.
    const again = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "再译" } }] }),
    );
    await chatCompletion({
      messages,
      config: museConfig,
      fetchImpl: again as unknown as typeof fetch,
    });
    expect(again).toHaveBeenCalledTimes(1);
    const [url, init] = again.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.cline.bot/api/v1/chat/completions");
    expect(JSON.parse(String(init.body)).reasoning).toBeUndefined();
  });
});

describe("chatCompletion", () => {
  it("returns the translated content and sends the expected request", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        model: "gpt-4o-mini",
        choices: [{ message: { content: "减轻（v.）" } }],
      }),
    );
    const result = await chatCompletion({
      messages,
      config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.content).toBe("减轻（v.）");
    expect(result.model).toBe("gpt-4o-mini");

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    const body = JSON.parse(String(init.body));
    expect(body.stream).toBe(false);
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.temperature).toBe(0.3);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer sk-test",
    );
  });

  it("maps HTTP errors and keeps the provider message", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: "invalid api key" } }, 401),
    );
    await expect(
      chatCompletion({
        messages,
        config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "HTTP", status: 401 });
  });

  it("maps network failures", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connection refused");
    });
    await expect(
      chatCompletion({
        messages,
        config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("maps aborts to TIMEOUT", async () => {
    const fetchImpl = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    await expect(
      chatCompletion({
        messages,
        config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("distinguishes caller cancellation from a timeout", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    await expect(
      chatCompletion({
        messages,
        config,
        signal: controller.signal,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("refuses to run without an API key", async () => {
    const fetchImpl = vi.fn();
    await expect(
      chatCompletion({
        messages,
        config: { ...config, apiKey: "" },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a non-JSON body on a 200 response", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("not json", { status: 200 }),
    );
    await expect(
      chatCompletion({
        messages,
        config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "PARSE" });
  });

  it("produces a LlmError instance", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 500));
    try {
      await chatCompletion({
        messages,
        config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(LlmError);
    }
  });
});

describe("provider presets", () => {
  it("uses the deepseek preset", () => {
    const resolved = resolveProviderConfig({ provider: "deepseek" });
    expect(resolved.baseURL).toBe("https://api.deepseek.com/v1");
    expect(resolved.model).toBe("deepseek-chat");
  });

  it("lets explicit values win over presets", () => {
    const resolved = resolveProviderConfig({
      provider: "openai",
      baseURL: "https://gateway.local/v1",
      model: "my-model",
    });
    expect(resolved.baseURL).toBe("https://gateway.local/v1");
    expect(resolved.model).toBe("my-model");
  });

  it("needs a key, a URL and a model to be configured", () => {
    expect(isConfigured(config)).toBe(true);
    expect(isConfigured({ ...config, apiKey: "" })).toBe(false);
    expect(isConfigured({ ...config, model: "" })).toBe(false);
    expect(
      isConfigured(resolveProviderConfig({ provider: "custom", apiKey: "k" })),
    ).toBe(false);
  });

  it("normalizes unknown provider ids", () => {
    expect(normalizeProviderId("deepseek")).toBe("deepseek");
    expect(normalizeProviderId("nope")).toBe("openai");
  });

  it("streams by default and can be turned off", () => {
    expect(resolveProviderConfig({ provider: "openai" }).stream).toBe(true);
    expect(
      resolveProviderConfig({ provider: "openai", stream: false }).stream,
    ).toBe(false);
  });
});

describe("session ids", () => {
  const commandConfig = {
    ...resolveProviderConfig({ provider: "commandcode", apiKey: "k" }),
    stream: false,
  };

  function sessionIdOf(init: RequestInit): string | undefined {
    return (init.headers as Record<string, string>)[
      COMMAND_CODE_SESSION_HEADER
    ];
  }

  it("mints a UUID-shaped id that the gateway accepts", () => {
    const id = createSessionId();
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // Printable ASCII and well inside the documented 256-character limit.
    expect(id.length).toBeLessThanOrEqual(256);
    expect(createSessionId()).not.toBe(id);
  });

  it("is stable inside one conversation and new for the next", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    const doFetch = fetchImpl as unknown as typeof fetch;
    await chatCompletion({
      messages,
      config: commandConfig,
      fetchImpl: doFetch,
    });
    await chatCompletion({
      messages,
      config: commandConfig,
      fetchImpl: doFetch,
    });

    const first = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const second = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(first[0]).toBe(
      "https://api.commandcode.ai/provider/v1/chat/completions",
    );
    expect(sessionIdOf(first[1])).toBeTruthy();
    // One request per translation means one conversation per request.
    expect(sessionIdOf(second[1])).not.toBe(sessionIdOf(first[1]));
  });

  it("reuses the id when the same conversation is retried", async () => {
    resetThinkingSupportCache();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: "Reasoning is mandatory for this endpoint" },
          500,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: "译文" } }] }),
      );
    await chatCompletion({
      messages,
      config: {
        ...resolveProviderConfig({
          provider: "clinepass",
          apiKey: "k",
          baseURL: "https://api.commandcode.ai/provider/v1",
          model: "cline-pass/glm-5.3",
        }),
        stream: false,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const attempts = fetchImpl.mock.calls.map(
      (call) => (call as unknown as [string, RequestInit])[1],
    );
    expect(attempts).toHaveLength(2);
    expect(sessionIdOf(attempts[1])).toBe(sessionIdOf(attempts[0]));
  });

  it("sends nothing to a provider that does not ask for it", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "译文" } }] }),
    );
    await chatCompletion({
      messages,
      config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(sessionIdOf(init)).toBeUndefined();
  });
});

describe("responseLog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the head of a long answer and redacts the credential", async () => {
    const lines: string[] = [];
    vi.stubGlobal("Zotero", {
      debug: (line: string) => lines.push(line),
      Prefs: { get: () => true },
    });
    const answer = `${"sk-test ".repeat(10)}tail`;
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        choices: [{ message: { content: answer }, finish_reason: "stop" }],
      }),
    );

    const result = await chatCompletion({
      messages,
      config: { ...config, apiKey: "sk-test" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      responseLog: {
        label: "test response",
        context: { tag: "x" },
        maxChars: 12,
      },
    });

    expect(result.content).toBe(answer);
    const logged = lines
      .filter((line) => line.includes("] test response "))
      .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      tag: "x",
      provider: "openai",
      finishReason: "stop",
      // Counted before redaction, so it matches the raw answer length.
      chars: answer.length,
      loggedChars: 12,
      truncated: true,
    });
    expect(logged[0].text).toHaveLength(12);
    expect(JSON.stringify(logged[0])).not.toContain("sk-test");
  });
});
