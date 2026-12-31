import { afterEach, expect, it, vi } from "vitest";
import { startPreprocess } from "../src/modules/preprocess/job";
import { getEpubSections } from "../src/modules/reader/textSource";
import {
  existingEntryKeys,
  putEntries,
  saveAttachmentState,
} from "../src/modules/cache/db";
import { sentenceKey, wordKey } from "../src/modules/cache/keys";
import { getString } from "../src/utils/locale";

vi.mock("../src/modules/reader/textSource", () => ({
  getItemTitle: () => "",
  getItemLanguage: () => "",
  getEpubSections: vi.fn(async () => [{ href: "", text: "Private sentence." }]),
}));
vi.mock("../src/modules/cache/db", () => ({
  getCacheDb: async () => ({}),
  existingEntryKeys: vi.fn(async () => new Set<string>()),
  getMeta: async () => "3",
  saveAttachmentState: vi.fn(async () => {}),
  putEntries: vi.fn(async (rows: unknown[]) => rows.length),
}));
vi.mock("../src/utils/locale", () => ({
  getString: vi.fn((key: string) => key),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function installZotero(debug = false, prefs: Record<string, unknown> = {}) {
  const lines: string[] = [];
  vi.stubGlobal("Zotero", {
    debug: (line: string) => lines.push(line),
    Items: {
      get: () => ({
        isAttachment: () => true,
        attachmentContentType: "application/epub+zip",
      }),
    },
    Prefs: {
      get(key: string) {
        const name = key.split(".").at(-1)!;
        if (Object.hasOwn(prefs, name)) return prefs[name];
        if (key.endsWith(".apiKey")) return "private-key";
        if (key.endsWith(".model")) return "test-model";
        if (key.endsWith(".prefetchDelayMs")) return 0;
        if (key.endsWith(".debug")) return debug;
        return undefined;
      },
    },
  });
  return lines;
}

function completion(content: string, finish_reason = "stop") {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason }],
      usage: { completion_tokens: 37 },
    }),
  );
}

function requests(lines: string[]) {
  return lines
    .filter((line) => line.includes("] preprocess request "))
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
}

function responses(lines: string[]) {
  return lines
    .filter((line) => line.includes("] preprocess response "))
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
}

/** The stubbed Zotero has no windows; the job only needs `confirm`. */
function installConfirm(answer: boolean) {
  const confirm = vi.fn(() => answer);
  const zotero = (
    globalThis as unknown as {
      Zotero: { getMainWindow: () => { confirm: () => boolean } };
    }
  ).Zotero;
  zotero.getMainWindow = () => ({ confirm });
  return confirm;
}

it("previews cache hits after the lookup and writes nothing when declined", async () => {
  const sentence = "Alpha bravo charlie delta.";
  vi.mocked(getEpubSections).mockResolvedValueOnce([
    { href: "", text: sentence },
  ]);
  vi.mocked(existingEntryKeys).mockResolvedValueOnce(
    new Set([`${wordKey("Alpha")}\u0000${sentenceKey(sentence)}`]),
  );
  const lines = installZotero(true, {
    prefetchBatchSize: 2,
    prefetchConcurrency: 1,
  });
  const confirm = installConfirm(false);
  vi.mocked(getString).mockClear();
  vi.mocked(saveAttachmentState).mockClear();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  expect(await startPreprocess(42)).toEqual({
    status: "not-started",
    reason: "declined",
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  // Four candidates, one already cached, three left: two chunks of 2 and 1.
  expect(getString).toHaveBeenCalledWith("prefetch-confirm", {
    planned: "4",
    existing: "1",
    pending: "3",
    requests: "2",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(saveAttachmentState).not.toHaveBeenCalled();
  expect(lines.join("\n")).not.toContain("preprocess job");
});

it("finishes without a prompt or a request when every candidate is cached", async () => {
  const sentence = "Private sentence.";
  vi.mocked(existingEntryKeys).mockResolvedValueOnce(
    new Set([
      `${wordKey("Private")}\u0000${sentenceKey(sentence)}`,
      `${wordKey("sentence")}\u0000${sentenceKey(sentence)}`,
    ]),
  );
  installZotero(true);
  const confirm = installConfirm(true);
  vi.mocked(saveAttachmentState).mockClear();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  expect(await startPreprocess(42)).toEqual({
    status: "done",
    done: 2,
    failed: 0,
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(saveAttachmentState).toHaveBeenCalledWith(
    expect.objectContaining({ state: "done", total: 2, done: 2 }),
  );
});

it("matches the actual POST body and connects each attempt to its batch error", async () => {
  vi.useFakeTimers();
  const lines = installZotero(true);
  const answer = "one\n美式音标：/a/\n英式音标：/a/";
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(completion("", "length"))
    .mockResolvedValueOnce(completion("[[1]]\ninvalid"))
    .mockResolvedValueOnce(completion(`[[1]]\n${answer}\n[[2]]\n${answer}`));
  vi.stubGlobal("fetch", fetch);
  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toMatchObject({ done: 2 });
  const logged = requests(lines);
  expect(logged).toHaveLength(3);
  expect(logged[0]).toMatchObject({
    mode: "batch",
    attempt: 1,
    send: 1,
    sharedSentences: true,
    timeoutMs: 30000,
    attachment: 42,
    provider: "openai",
    items: [
      { item: 1, word: "Private", sentence: "Private sentence." },
      { item: 2, word: "sentence", sentence: "Private sentence." },
    ],
  });
  for (const [i, call] of fetch.mock.calls.entries()) {
    expect(logged[i].body).toEqual(JSON.parse(call[1].body));
  }
  // The batch system prompt is rendered as well; a literal `{targetLang}`
  // would otherwise be sent to the model on every preprocessing request.
  expect(logged[0].body.messages[0].content).toContain("zh-CN");
  expect(logged[0].body.messages[0].content).not.toContain("{targetLang}");
  expect(logged[1].batchId).toBe(logged[0].batchId);
  expect(logged[1].attempt).toBe(2);
  expect(logged[1].body.max_tokens).toBe(2 * logged[0].body.max_tokens);
  expect(logged[2].sharedSentences).toBe(false);
  expect(logged[2].batchId).not.toBe(logged[0].batchId);
  expect(
    lines.find((line) => line.includes('"reason":"LINE_COUNT"')),
  ).toContain(logged[1].batchId);
  expect(lines.join("\n")).not.toMatch(/private-key|Authorization|https:\/\//i);
});

it("records the raw answer next to the request that asked for it", async () => {
  vi.useFakeTimers();
  const lines = installZotero(true);
  const answer = "one\n美式音标：/a/\n英式音标：/a/";
  const reply = `[[1]]\n${answer}\n[[2]]\n${answer}`;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => completion(reply)),
  );
  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toMatchObject({ done: 2 });

  const asked = requests(lines);
  const answers = responses(lines);
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({
    batchId: asked[0].batchId,
    attachment: 42,
    attempt: 1,
    mode: "batch",
    items: 2,
    provider: "openai",
    model: "test-model",
    finishReason: "stop",
    truncated: false,
  });
  // The whole answer, not a formatting hint: this is what proves why an item
  // was rejected as MISSING_US_LABEL.
  expect(answers[0].text).toBe(reply);
  expect(answers[0].chars).toBe(reply.length);
  expect(answers[0].loggedChars).toBe(reply.length);
});

it("logs full sentences for custom single-word templates and redacts credentials", async () => {
  const sentence = "Private ".repeat(25) + "sentence.";
  vi.mocked(getEpubSections).mockResolvedValueOnce([
    { href: "", text: sentence },
  ]);
  const lines = installZotero(true, {
    prefetchBatchSize: 1,
    promptProfiles: JSON.stringify({
      word: {
        name: "custom",
        system: "Test private-key Bearer example-token {targetLang}",
        user: "{text}",
      },
    }),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => completion("one")),
  );
  expect(await startPreprocess(42, { confirm: false })).toMatchObject({
    done: 2,
  });
  const logged = requests(lines);
  expect(logged).toHaveLength(2);
  expect(logged[0].mode).toBe("single");
  expect(logged[0].items[0].sentence).toBe(sentence);
  expect(logged[0].body.messages[1].content).toBe(logged[0].items[0].word);
  expect(logged[0].body.messages[0].content).toContain("[REDACTED]");
  // The single-item fallback renders variables too, instead of sending the
  // literal `{targetLang}` placeholder to the model.
  expect(logged[0].body.messages[0].content).toContain("zh-CN");
  expect(logged[0].body.messages[0].content).not.toContain("{targetLang}");
  expect(lines.join("\n")).not.toMatch(/private-key|example-token/i);
});

it("logs safe diagnostics across retries and the shared-to-standard fallback", async () => {
  vi.useFakeTimers();
  const lines = installZotero();
  const answer = "private translation\n美式音标：/a/\n英式音标：/a/";
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(completion("", "length"))
    .mockResolvedValueOnce(
      completion("[[1]]\nprivate translation\n[[2]]", "private gateway text"),
    )
    .mockResolvedValueOnce(completion(`[[1]]\n${answer}\n[[2]]\n${answer}`));
  vi.stubGlobal("fetch", fetch);
  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toEqual({ status: "done", done: 2, failed: 0 });
  expect(fetch).toHaveBeenCalledTimes(3);
  const errors = lines
    .filter((line) => line.includes("WARN batch parse failed "))
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
  expect(errors).toHaveLength(2);
  expect(errors[0]).toMatchObject({
    batchId: expect.any(String),
    attachment: 42,
    attempt: 1,
    model: "test-model",
    reason: "EMPTY_CONTENT",
    finishReason: "length",
    completionTokens: 37,
    retryInMs: expect.any(Number),
  });
  expect(errors[1]).toMatchObject({
    attempt: 2,
    batchId: errors[0].batchId,
    sharedSentences: true,
    reason: "LINE_COUNT",
    failedItem: 1,
    expectedItems: 2,
    actualItems: 2,
    expectedLines: 3,
    rawLines: 1,
    normalizedLines: 1,
    finishReason: "other",
  });
  expect(lines.join("\n")).not.toMatch(/private/i);
  // Debug is off here: the answers themselves must stay out of the log.
  expect(responses(lines)).toHaveLength(0);
});

it("grows a degraded batch back to two items after enough single successes", async () => {
  vi.useFakeTimers();
  const text = "Alpha bravo charlie delta echo foxtrot golf hotel.";
  vi.mocked(getEpubSections).mockResolvedValueOnce([{ href: "", text }]);
  const lines = installZotero(true, {
    prefetchBatchSize: 2,
    prefetchConcurrency: 1,
    prefetchShareSentences: false,
  });
  const answer = "one\n美式音标：/a/\n英式音标：/a/";
  let calls = 0;
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    calls += 1;
    if (calls === 1) {
      // Nothing verifiable in the pair: it is split into two single requests.
      return completion("[[1]]\ninvalid");
    }
    const body = JSON.parse(String(init.body));
    const blocks = String(body.messages[1].content).includes("[[2]]") ? 2 : 1;
    const content = Array.from(
      { length: blocks },
      (_unused, index) => `[[${index + 1}]]\n${answer}`,
    ).join("\n");
    return completion(blocks === 1 ? answer : content);
  });
  vi.stubGlobal("fetch", fetch);

  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toEqual({ status: "done", done: 8, failed: 0 });

  const asked = requests(lines);
  expect(asked[0]).toMatchObject({ mode: "batch", items: expect.any(Array) });
  expect(asked[0].items).toHaveLength(2);
  // One item per request while the job is degraded.
  expect(asked.slice(1, 6).map((entry) => entry.mode)).toEqual([
    "single",
    "single",
    "single",
    "single",
    "single",
  ]);
  // After five stored answers the pair is asked for again as a batch.
  const rebatched = asked.slice(6).filter((entry) => entry.mode === "batch");
  expect(rebatched).toHaveLength(1);
  expect(rebatched[0].items).toHaveLength(2);

  const probe = lines.filter((line) =>
    line.includes("preprocess batch recovery probing"),
  );
  expect(probe).toHaveLength(1);
  expect(JSON.parse(probe[0].slice(probe[0].indexOf("{")))).toEqual({
    batchSize: 2,
    singleSuccesses: 5,
  });
  // The probe precedes the request it re-enabled.
  expect(lines.indexOf(probe[0])).toBeLessThan(
    lines.findIndex(
      (line) =>
        line.includes(`"batchId":"${rebatched[0].batchId}"`) &&
        line.includes("preprocess request"),
    ),
  );
  const summary = lines.find((line) =>
    line.includes("preprocess usage summary"),
  );
  expect(JSON.parse(summary!.slice(summary!.indexOf("{")))).toMatchObject({
    recoveryProbes: 1,
    splitBatches: 1,
  });
});

it("accepts a batch that drops the phonetic labels and stores them restored", async () => {
  const lines = installZotero(false, { prefetchDelayMs: 0 });
  const reply = [
    "[[1]]",
    "一（num.）",
    "/wʌn/",
    "/wʌn/",
    "[[2]]",
    "二（num.）",
    "/tuː/",
    "/tuː/",
  ].join("\n");
  const fetch = vi.fn(async () => completion(reply));
  vi.stubGlobal("fetch", fetch);
  vi.mocked(putEntries).mockClear();

  expect(await startPreprocess(42, { confirm: false })).toEqual({
    status: "done",
    done: 2,
    failed: 0,
  });
  // One batch, no shrink and no single fallback: this is the saving.
  expect(fetch).toHaveBeenCalledTimes(1);
  const saved = vi
    .mocked(putEntries)
    .mock.calls.at(-1)![0] as unknown as Array<{
    translation: string;
  }>;
  expect(saved.map((row) => row.translation)).toEqual([
    "一（num.）\n美式音标：/wʌn/\n英式音标：/wʌn/",
    "二（num.）\n美式音标：/tuː/\n英式音标：/tuː/",
  ]);
  expect(lines.join("\n")).not.toContain("batch parse failed");
});

it("identifies a retryable HTTP failure separately from parsing", async () => {
  vi.useFakeTimers();
  const lines = installZotero();
  const answer = "one\n美式音标：/a/\n英式音标：/a/";
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        new Response("private gateway text", { status: 503 }),
      )
      .mockResolvedValueOnce(completion(`[[1]]\n${answer}\n[[2]]\n${answer}`)),
  );
  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toMatchObject({ done: 2 });
  expect(lines.join("\n")).toContain("WARN batch request failed");
  expect(lines.join("\n")).toContain('"status":503');
  expect(lines.join("\n")).not.toMatch(/private|batch parse failed/i);
});

it("separates invalid JSON from invalid batch text without logging the body", async () => {
  const lines = installZotero();
  const answer = "one\n美式音标：/a/\n英式音标：/a/";
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response("<html>private gateway text</html>"))
      .mockResolvedValueOnce(completion(`[[1]]\n${answer}\n[[2]]\n${answer}`)),
  );
  expect(await startPreprocess(42, { confirm: false })).toMatchObject({
    done: 2,
  });
  expect(lines.join("\n")).toContain('"reason":"INVALID_JSON"');
  expect(lines.join("\n")).not.toMatch(/private/i);
});

it("keeps verified items and retries only the rejected number", async () => {
  const lines = installZotero(true);
  const good = "one\n美式音标：/a/\n英式音标：/a/";
  const bad = "two\n美式音标：none\n英式音标：/b/";
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(completion(`[[1]]\n${good}\n[[2]]\n${bad}`))
    .mockResolvedValueOnce(completion("two\n美式音标：/b/\n英式音标：/b/"));
  vi.stubGlobal("fetch", fetch);
  expect(await startPreprocess(42, { confirm: false })).toEqual({
    status: "done",
    done: 2,
    failed: 0,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const logged = requests(lines);
  expect(logged[0]).toMatchObject({ mode: "batch", expectedItems: 2 });
  expect(logged[1]).toMatchObject({ mode: "single" });
  // The accepted item is stored, never resent; only the rejected one goes
  // through the established single-item protocol.
  expect(logged[1].body.messages[1].content).toContain(
    "Selected text: sentence",
  );
});

it("keeps a shared-format failure local to its batch", async () => {
  vi.useFakeTimers();
  vi.mocked(getEpubSections).mockResolvedValueOnce([
    { href: "", text: "Alpha bravo charlie delta." },
  ]);
  const lines = installZotero(true, {
    prefetchBatchSize: 2,
    prefetchConcurrency: 1,
  });
  const answer = (one: string, two: string) =>
    `[[1]]\n${one}\n美式音标：/a/\n英式音标：/a/\n[[2]]\n${two}\n美式音标：/b/\n英式音标：/b/`;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(completion("[[1]]\nbroken"))
    .mockResolvedValueOnce(completion(answer("one", "two")))
    .mockResolvedValueOnce(completion(answer("three", "four")));
  vi.stubGlobal("fetch", fetch);
  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toEqual({ status: "done", done: 4, failed: 0 });
  expect(fetch).toHaveBeenCalledTimes(3);
  const logged = requests(lines);
  expect(logged[0].sharedSentences).toBe(true);
  // Only this chunk dropped the shared envelope; the next batch uses it again.
  expect(logged[1].sharedSentences).toBe(false);
  expect(logged[2].sharedSentences).toBe(true);
});

it("summarises usage per thousand written items without leaking text", async () => {
  const lines = installZotero(true);
  const answer = "one\n美式音标：/a/\n英式音标：/a/";
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(completion(`[[1]]\n${answer}\n[[2]]\n${answer}`));
  vi.stubGlobal("fetch", fetch);
  expect(await startPreprocess(42, { confirm: false })).toMatchObject({
    done: 2,
  });
  const summaryLine = lines.find((line) =>
    line.includes("preprocess usage summary"),
  );
  const summary = JSON.parse(summaryLine!.slice(summaryLine!.indexOf("{")));
  expect(summary).toMatchObject({
    requests: 1,
    usageResponses: 1,
    usageMissing: 0,
    usageCoverage: 1,
    completionTokens: 37,
    tokensPer1000Written: 18500,
    written: 2,
  });
  expect(summaryLine).not.toMatch(/private|sentence|美式音标/i);
});

it("pauses on an exhausted provider instead of disabling batching", async () => {
  vi.useFakeTimers();
  const lines = installZotero(true);
  const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const job = startPreprocess(42, { confirm: false });
  await vi.runAllTimersAsync();
  expect(await job).toMatchObject({ status: "paused", done: 0 });
  // Three attempts for the batch; no per-item fallback after the provider died.
  expect(fetch).toHaveBeenCalledTimes(3);
  const logged = requests(lines);
  for (const request of logged) {
    expect(request.mode).toBe("batch");
  }
});
