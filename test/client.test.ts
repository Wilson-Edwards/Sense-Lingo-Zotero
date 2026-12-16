import { describe, expect, it } from "vitest";

import {
  LlmError,
  buildChatEndpoint,
  normalizeBaseURL,
  parseChatCompletion,
  parseRetryAfter,
  parseUsage,
  redactCredential,
  parseStreamChunk,
} from "../src/modules/llm/client";

describe("normalizeBaseURL", () => {
  it("keeps a full path", () => {
    expect(normalizeBaseURL("https://api.deepseek.com/v1")).toBe(
      "https://api.deepseek.com/v1",
    );
  });

  it("appends /v1 to a bare host", () => {
    expect(normalizeBaseURL("https://api.openai.com")).toBe(
      "https://api.openai.com/v1",
    );
  });

  it("strips trailing slashes", () => {
    expect(normalizeBaseURL("https://x.dev/v1///")).toBe("https://x.dev/v1");
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("2", 0)).toBe(2000);
    expect(parseRetryAfter("Thu, 01 Jan 1970 00:00:03 GMT", 1000)).toBe(2000);
  });

  it("ignores invalid values", () => {
    expect(parseRetryAfter("later")).toBeUndefined();
  });
});

describe("redactCredential", () => {
  it("removes raw keys and bearer credentials", () => {
    expect(
      redactCredential(
        "key sk-secret; Authorization: Bearer abc.def",
        "sk-secret",
      ),
    ).toBe("key [REDACTED]; Authorization: Bearer [REDACTED]");
  });
});

describe("buildChatEndpoint", () => {
  it("builds the chat completions URL", () => {
    expect(buildChatEndpoint("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
  });

  it("does not duplicate an existing suffix", () => {
    expect(buildChatEndpoint("https://gateway.local/v1/chat/completions")).toBe(
      "https://gateway.local/v1/chat/completions",
    );
  });
});

describe("parseChatCompletion", () => {
  it("reads a string message", () => {
    expect(
      parseChatCompletion({
        model: "gpt-test",
        choices: [{ message: { content: " 译文 " } }],
      }),
    ).toEqual({ content: "译文", model: "gpt-test" });
  });

  it("joins array content parts", () => {
    expect(
      parseChatCompletion({
        choices: [{ message: { content: [{ text: "a" }, "b"] } }],
      }).content,
    ).toBe("ab");
  });

  it("throws EMPTY on an empty message", () => {
    expect(() => parseChatCompletion({ choices: [] })).toThrowError(LlmError);
    try {
      parseChatCompletion({ choices: [] });
    } catch (e) {
      expect((e as LlmError).code).toBe("EMPTY");
    }
  });

  it("throws on a non-object payload", () => {
    expect(() => parseChatCompletion("nope")).toThrowError(LlmError);
  });

  describe("parseStreamChunk", () => {
    it("reads the delta text and model", () => {
      expect(
        parseStreamChunk({
          model: "gpt-test",
          choices: [{ delta: { content: "减" } }],
        }),
      ).toEqual({ delta: "减", model: "gpt-test" });
    });

    it("joins array delta parts", () => {
      expect(
        parseStreamChunk({
          choices: [{ delta: { content: [{ text: "a" }, "b"] } }],
        }).delta,
      ).toBe("ab");
    });

    it("returns an empty delta when there is no content", () => {
      expect(parseStreamChunk({ choices: [{ delta: {} }] })).toEqual({
        delta: "",
        model: undefined,
      });
      expect(parseStreamChunk(null)).toEqual({ delta: "" });
    });
  });

  describe("usage accounting", () => {
    it("reads prompt, completion, cached and reasoning counters", () => {
      expect(
        parseUsage({
          prompt_tokens: 120,
          completion_tokens: 30,
          total_tokens: 150,
          prompt_tokens_details: { cached_tokens: 80 },
          completion_tokens_details: { reasoning_tokens: 12 },
        }),
      ).toEqual({
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedPromptTokens: 80,
        reasoningTokens: 12,
      });
    });

    it("accepts the DeepSeek cache-hit field and ignores invalid counts", () => {
      expect(
        parseUsage({
          prompt_tokens: 20,
          prompt_cache_hit_tokens: 8,
          completion_tokens: -1,
        }),
      ).toEqual({ promptTokens: 20, cachedPromptTokens: 8 });
      expect(parseUsage({})).toBeUndefined();
      expect(parseUsage(null)).toBeUndefined();
      expect(parseUsage({ input_tokens: 7, output_tokens: 3 })).toEqual({
        promptTokens: 7,
        completionTokens: 3,
      });
    });

    it("keeps usage and the finish reason on an empty answer", () => {
      try {
        parseChatCompletion({
          choices: [{ message: { content: "" }, finish_reason: "length" }],
          usage: { prompt_tokens: 11, completion_tokens: 200 },
        });
        expect.unreachable("an empty answer must throw");
      } catch (e) {
        const error = e as LlmError;
        expect(error.code).toBe("EMPTY");
        expect(error.completion).toMatchObject({
          finishReason: "length",
          completionTokens: 200,
          usage: { promptTokens: 11, completionTokens: 200 },
        });
      }
    });

    it("keeps usage on a successful response", () => {
      expect(
        parseChatCompletion({
          choices: [{ message: { content: "译文" } }],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        }),
      ).toMatchObject({
        content: "译文",
        usage: { promptTokens: 9, completionTokens: 3, totalTokens: 12 },
      });
    });

    it("collects usage from a streamed final chunk", () => {
      expect(
        parseStreamChunk({
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }),
      ).toMatchObject({ usage: { promptTokens: 5, completionTokens: 2 } });
    });
  });
});
