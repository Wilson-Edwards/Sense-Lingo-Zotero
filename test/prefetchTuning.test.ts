import { describe, expect, it } from "vitest";

import {
  defaultPrefetchTuning,
  parsePrefetchTuning,
  serializePrefetchTuning,
  switchPrefetchTuning,
  type PrefetchTuning,
} from "../src/modules/preprocess/tuning";

const defaults = defaultPrefetchTuning();

function tuning(overrides: Partial<PrefetchTuning> = {}): PrefetchTuning {
  return { ...defaults, ...overrides };
}

describe("per-provider prefetch tuning", () => {
  it("takes its defaults from the numeric pref schema", () => {
    expect(defaults).toEqual({
      batchSize: 12,
      concurrency: 2,
      delayMs: 200,
      maxSentencesPerWord: 3,
    });
  });

  it("clamps stored values through the numeric schema", () => {
    expect(
      parsePrefetchTuning(
        '{"deepseek":{"batchSize":0,"concurrency":99,"delayMs":-5,"maxSentencesPerWord":100}}',
      ),
    ).toEqual({
      deepseek: tuning({
        batchSize: 1,
        concurrency: 8,
        delayMs: 0,
        maxSentencesPerWord: 20,
      }),
    });
  });

  it("fills a partial record from the defaults, not from another provider", () => {
    expect(parsePrefetchTuning('{"openai":{"batchSize":4}}')).toEqual({
      openai: tuning({ batchSize: 4 }),
    });
  });

  it("ignores empty, malformed and unknown data", () => {
    expect(parsePrefetchTuning("")).toEqual({});
    expect(parsePrefetchTuning("   ")).toEqual({});
    expect(parsePrefetchTuning("not json")).toEqual({});
    expect(parsePrefetchTuning("[]")).toEqual({});
    expect(parsePrefetchTuning('{"nope":{"batchSize":4}}')).toEqual({});
    expect(parsePrefetchTuning('{"openai":"oops"}')).toEqual({});
  });

  it("drops entries that carry nothing but defaults", () => {
    expect(serializePrefetchTuning({})).toBe("");
    expect(serializePrefetchTuning({ openai: defaults })).toBe("");
  });

  it("round-trips one record per provider", () => {
    const stored = {
      openai: tuning({ batchSize: 8, concurrency: 3 }),
      deepseek: tuning({ batchSize: 3, concurrency: 1, delayMs: 800 }),
    };
    const raw = serializePrefetchTuning(stored);
    expect(JSON.parse(raw)).toEqual(stored);
    expect(parsePrefetchTuning(raw)).toEqual(stored);
  });
});

describe("switching the provider the knobs belong to", () => {
  it("parks the active values and loads the target provider's", () => {
    const deepseek = tuning({ batchSize: 3, concurrency: 1, delayMs: 800 });
    const openai = tuning({ batchSize: 8, concurrency: 3, delayMs: 100 });
    const result = switchPrefetchTuning(
      { deepseek },
      "openai",
      "deepseek",
      openai,
    );
    expect(result.active).toEqual(deepseek);
    expect(result.stored).toEqual({ openai });
  });

  it("falls back to the defaults for a provider that was never tuned", () => {
    const result = switchPrefetchTuning(
      {},
      "openai",
      "clinepass",
      tuning({ batchSize: 4 }),
    );
    expect(result.active).toEqual(defaults);
    expect(result.stored).toEqual({ openai: tuning({ batchSize: 4 }) });
  });

  it("does not store the active provider twice", () => {
    const result = switchPrefetchTuning(
      { openai: tuning({ batchSize: 9 }) },
      "deepseek",
      "openai",
      tuning({ batchSize: 4 }),
    );
    expect(result.active).toEqual(tuning({ batchSize: 9 }));
    expect(result.stored).toEqual({ deepseek: tuning({ batchSize: 4 }) });
  });

  it("leaves an unchanged provider alone", () => {
    const result = switchPrefetchTuning(
      { deepseek: tuning({ batchSize: 2 }) },
      "openai",
      "openai",
      tuning({ batchSize: 5 }),
    );
    expect(result.active).toEqual(tuning({ batchSize: 5 }));
    expect(result.stored).toEqual({ deepseek: tuning({ batchSize: 2 }) });
  });
});
