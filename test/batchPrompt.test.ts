import { describe, expect, it } from "vitest";

import {
  buildBatchSystem,
  buildBatchUser,
  buildSentenceBatchUser,
  canBatch,
  canShareSentences,
  chunkEnd,
  chunkItems,
  countAnswerLines,
  countChunks,
  groupItemsBySentence,
  parseBatchOutput,
  parseBatchOutputItems,
} from "../src/modules/preprocess/batch";

function threeLines(meaning: string): string {
  return [`${meaning}（v.）`, "美式音标：/ˈtest/", "英式音标：/ˈtest/"].join(
    "\n",
  );
}

describe("chunkItems", () => {
  it("splits by item count", () => {
    const items = Array.from({ length: 5 }, (_unused, index) => ({
      word: `w${index}`,
      sentence: "short sentence",
    }));
    expect(chunkItems(items, { maxItems: 2, maxChars: 10_000 })).toHaveLength(
      3,
    );
  });

  it("splits by character budget", () => {
    const items = Array.from({ length: 4 }, (_unused, index) => ({
      word: `w${index}`,
      sentence: "x".repeat(300),
    }));
    const chunks = chunkItems(items, { maxItems: 100, maxChars: 700 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("gives an oversized item a chunk of its own", () => {
    const items = [
      { word: "a", sentence: "small" },
      { word: "b", sentence: "x".repeat(5000) },
      { word: "c", sentence: "small" },
    ];
    const chunks = chunkItems(items, { maxItems: 10, maxChars: 1000 });
    expect(chunks).toHaveLength(3);
    expect(chunks[1][0].word).toBe("b");
  });

  it("walks the same chunks with a cursor without building them", () => {
    const items = Array.from({ length: 7 }, (_unused, index) => ({
      word: `w${index}`,
      sentence: index < 3 ? "A shared sentence." : `Sentence ${index}.`,
    }));
    for (const sharedSentences of [false, true]) {
      const options = { maxItems: 3, maxChars: 120, sharedSentences };
      const chunks = chunkItems(items, options);
      expect(countChunks(items, options)).toBe(chunks.length);
      const walked: number[] = [];
      let start = 0;
      while (start < items.length) {
        start = chunkEnd(items, start, options);
        walked.push(start);
      }
      let total = 0;
      expect(walked).toEqual(
        chunks.map((chunk) => {
          total += chunk.length;
          return total;
        }),
      );
    }
    expect(countChunks([], { maxItems: 3, maxChars: 120 })).toBe(0);
    expect(chunkEnd([], 0, { maxItems: 3, maxChars: 120 })).toBe(0);
  });
});

describe("shared sentences", () => {
  it("groups distant occurrences and sends each sentence once per batch", () => {
    const items = [
      { word: "bank", sentence: "A bank by the river." },
      { word: "other", sentence: "Another sentence." },
      { word: "river", sentence: "A bank by the river." },
    ];
    const grouped = groupItemsBySentence(items);
    expect(grouped.map((item) => item.word)).toEqual([
      "bank",
      "river",
      "other",
    ]);
    expect(buildSentenceBatchUser(grouped)).toBe(
      "Sentence: A bank by the river.\n[[1]]\nSelected text: bank\n[[2]]\nSelected text: river\nSentence: Another sentence.\n[[3]]\nSelected text: other",
    );
    expect(buildBatchSystem("BASE", 3, true)).toContain(
      "until the next Sentence",
    );
  });

  it("respects item and character limits even when a sentence spans batches", () => {
    const sentence = "x".repeat(300);
    const items = Array.from({ length: 5 }, (_, i) => ({
      word: `w${i}`,
      sentence,
    }));
    const chunks = chunkItems(items, {
      maxItems: 2,
      maxChars: 400,
      sharedSentences: true,
    });
    expect(chunks.map((chunk) => chunk.length)).toEqual([2, 2, 1]);
    for (const chunk of chunks) {
      expect(buildSentenceBatchUser(chunk).split(sentence)).toHaveLength(2);
    }
  });

  it("only rewrites the built-in user template", () => {
    expect(
      canShareSentences("Sentence: {sentence}\nSelected text: {text}"),
    ).toBe(true);
    expect(canShareSentences("Translate {text} within {sentence}")).toBe(false);
  });
});

describe("canBatch", () => {
  it("accepts templates without per-item variables", () => {
    expect(canBatch("You are a lexicographer. Target {targetLang}.")).toBe(
      true,
    );
  });

  it("rejects templates that interpolate the item", () => {
    expect(canBatch("Translate {text} in {sentence}")).toBe(false);
    expect(canBatch("Translate { word }")).toBe(false);
  });
});

describe("buildBatchSystem", () => {
  it("appends markers and the expected line count", () => {
    const system = buildBatchSystem("BASE", 3);
    expect(system.startsWith("BASE")).toBe(true);
    expect(system).toContain("[[1]]");
    expect(system).toContain("3 line(s)");
  });

  it("asks the batch to keep the phonetic labels", () => {
    expect(buildBatchSystem("BASE", 3)).toContain("美式音标");
    expect(buildBatchSystem("BASE", 1)).not.toContain("美式音标");
  });

  it("adapts to a one-line template", () => {
    const system = buildBatchSystem("BASE", 1);
    expect(system).toContain("1 line(s)");
    expect(system).not.toContain("<line 2 of item 1>");
  });
});

describe("buildBatchUser", () => {
  it("wraps each rendered user prompt in a marker block", () => {
    expect(buildBatchUser(["Sentence: A\nSelected text: x", "text"])).toBe(
      "[[1]]\nSentence: A\nSelected text: x\n[[2]]\ntext",
    );
  });
});

describe("countAnswerLines", () => {
  it("counts the normalized lines", () => {
    expect(countAnswerLines(threeLines("减轻"))).toBe(3);
    expect(countAnswerLines("只有一行")).toBe(1);
  });
});

describe("parseBatchOutput", () => {
  it.each([
    ["[[2]]\nprivate", "MARKER_COUNT", 1, 1],
    ["[[1]]\nprivate\n[[1]]\nprivate", "MARKER_ORDER", 2, 2],
    ["[[1]]\nprivate\n[[2]]", "LINE_COUNT", 1, 2],
    [
      "[[1]]\nprivate\n美音：/x/\n英式音标：/x/\n[[2]]",
      "MISSING_US_LABEL",
      1,
      2,
    ],
    [
      "[[1]]\nprivate\n美式音标：无\n英式音标：/x/\n[[2]]",
      "INVALID_US_IPA",
      1,
      2,
    ],
    [
      "[[1]]\nprivate\n美式音标：/x/\n英音：/x/\n[[2]]",
      "MISSING_UK_LABEL",
      1,
      2,
    ],
    [
      `[[1]]\n${threeLines("private")}\n[[2]]\nprivate\n美式音标：/x/\n英式音标：同上`,
      "INVALID_UK_IPA",
      2,
      2,
    ],
  ] as const)(
    "reports %s failures without the response",
    (raw, reason, failedItem, actualItems) => {
      const failures: unknown[] = [];
      expect(
        parseBatchOutput(raw, 2, 3, (failure) => failures.push(failure)),
      ).toBeNull();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ reason, failedItem, actualItems });
      expect(JSON.stringify(failures)).not.toContain("private");
    },
  );

  it("counts malformed markers without logging the appended word", () => {
    const raw = `[[1]]\n${threeLines("one")}\n[[2]] private\n${threeLines("two")}`;
    let failure;
    parseBatchOutput(raw, 2, 3, (value) => {
      failure = value;
    });
    expect(failure).toMatchObject({
      reason: "MARKER_COUNT",
      actualItems: 1,
      failedItem: 2,
      malformedMarkers: 1,
    });
  });

  it("parses a well-formed answer", () => {
    const raw = `[[1]]\n${threeLines("减轻")}\n[[2]]\n${threeLines("提出")}\n`;
    const parsed = parseBatchOutput(raw, 2, 3);
    expect(parsed).toHaveLength(2);
    expect(parsed?.[0]).toContain("减轻");
    expect(parsed?.[1]).toContain("提出");
  });

  it("tolerates preamble and trailing commentary", () => {
    const raw = `Sure, here you go:\n[[1]]\n${threeLines(
      "减轻",
    )}\n[[2]]\n${threeLines("提出")}\nHope this helps.`;
    expect(parseBatchOutput(raw, 2, 3)).toHaveLength(2);
  });

  it("rejects a missing item", () => {
    const raw = `[[1]]\n${threeLines("减轻")}\n[[3]]\n${threeLines("提出")}`;
    expect(parseBatchOutput(raw, 2, 3)).toBeNull();
  });

  it("rejects duplicate or out-of-order markers", () => {
    const raw = `[[2]]\n${threeLines("a")}\n[[1]]\n${threeLines("b")}`;
    expect(parseBatchOutput(raw, 2, 3)).toBeNull();
    const duplicate = `[[1]]\n${threeLines("a")}\n[[1]]\n${threeLines("b")}`;
    expect(parseBatchOutput(duplicate, 2, 3)).toBeNull();
  });

  it("accepts a block whose three lines were merged into one", () => {
    const joined = "大的（adj.） 美式音标：/bɪɡ/ 英式音标：/bɪɡ/";
    const parsed = parseBatchOutput(`[[1]]\n${joined}\n[[2]]\n${joined}`, 2, 3);
    expect(parsed).toHaveLength(2);
    expect(parsed?.[0]?.split("\n")).toHaveLength(3);
    expect(parsed?.[0]).toContain("美式音标：/bɪɡ/");
  });

  it("rejects a block with the wrong number of lines", () => {
    const raw = `[[1]]\n减轻（v.）\n[[2]]\n${threeLines("提出")}`;
    expect(parseBatchOutput(raw, 2, 3)).toBeNull();
  });

  it("rejects phonetic lines without a transcription", () => {
    const raw = [
      "[[1]]",
      "减轻（v.）",
      "美式音标：none",
      "英式音标：none",
      "[[2]]",
      ...threeLines("提出").split("\n"),
    ].join("\n");
    expect(parseBatchOutput(raw, 2, 3)).toBeNull();
  });

  it("supports a custom one-line template", () => {
    const raw = "[[1]]\n中文一\n[[2]]\n中文二";
    expect(parseBatchOutput(raw, 2, 1)).toEqual(["中文一", "中文二"]);
  });

  it("returns null when the count does not match", () => {
    const raw = `[[1]]\n${threeLines("a")}`;
    expect(parseBatchOutput(raw, 2, 3)).toBeNull();
  });
});

describe("parseBatchOutputItems", () => {
  it("keeps verified items and retries only the rejected number", () => {
    const raw = [
      "[[1]]",
      ...threeLines("减轻").split("\n"),
      "[[2]]",
      "提出（v.）",
      "美式音标：none",
      "英式音标：/x/",
    ].join("\n");
    const parsed = parseBatchOutputItems(raw, 2, 3);
    expect(parsed.fatal).toBeUndefined();
    expect(parsed.translations[0]).toContain("减轻");
    expect(parsed.translations[1]).toBeNull();
    expect(parsed.failures).toEqual([{ reason: "INVALID_US_IPA", item: 2 }]);
  });

  it("restores the labels when a block keeps only bare transcriptions", () => {
    const raw = [
      "[[1]]",
      "减轻（v.）",
      "/əˈvɔɪd/",
      "/əˈvɔɪd/",
      "[[2]]",
      "提出（v.）",
      "/rɪˈzʌlt/",
      "/rɪˈzʌlt/",
    ].join("\n");
    const parsed = parseBatchOutputItems(raw, 2, 3);
    expect(parsed.failures).toEqual([]);
    expect(parsed.translations).toEqual([
      "减轻（v.）\n美式音标：/əˈvɔɪd/\n英式音标：/əˈvɔɪd/",
      "提出（v.）\n美式音标：/rɪˈzʌlt/\n英式音标：/rɪˈzʌlt/",
    ]);
  });

  it("keeps the strict check when only one label survived", () => {
    const raw = "[[1]]\n减轻（v.）\n美式音标：/x/\n/x/";
    expect(parseBatchOutputItems(raw, 1, 3).failures).toEqual([
      { reason: "MISSING_UK_LABEL", item: 1 },
    ]);
  });

  it("rejects a bare pair when a line is not a transcription", () => {
    const raw = "[[1]]\n减轻（v.）\n无\n/x/";
    expect(parseBatchOutputItems(raw, 1, 3).failures).toEqual([
      { reason: "INVALID_US_IPA", item: 1 },
    ]);
  });

  it("keeps the complete prefix of a truncated answer", () => {
    const raw = `[[1]]\n${threeLines("one")}\n[[2]]\n${threeLines("two")}`;
    const parsed = parseBatchOutputItems(raw, 3, 3);
    expect(parsed.translations[0]).toContain("one");
    expect(parsed.translations[1]).toContain("two");
    expect(parsed.translations[2]).toBeNull();
    expect(parsed.failures).toEqual([{ reason: "MISSING_MARKER", item: 3 }]);
  });

  it("matches by echoed number even when a number is missing", () => {
    const raw = `[[1]]\n${threeLines("one")}\n[[3]]\n${threeLines("three")}`;
    const parsed = parseBatchOutputItems(raw, 3, 3);
    expect(parsed.translations[0]).toContain("one");
    expect(parsed.translations[2]).toContain("three");
    expect(parsed.failures).toEqual([{ reason: "MISSING_MARKER", item: 2 }]);
  });

  it("rejects out-of-order markers instead of shifting translations", () => {
    const raw = `[[2]]\n${threeLines("two")}\n[[1]]\n${threeLines("one")}`;
    const parsed = parseBatchOutputItems(raw, 2, 3);
    expect(parsed.fatal).toMatchObject({
      reason: "MARKER_ORDER",
      failedItem: 1,
    });
    expect(parsed.translations).toEqual([null, null]);
  });

  it("keeps item one when the next marker is malformed", () => {
    const raw = `[[1]]\n${threeLines("one")}\n[[2]] private\n${threeLines("two")}`;
    const parsed = parseBatchOutputItems(raw, 2, 3);
    expect(parsed.translations[0]).toContain("one");
    expect(parsed.failures).toEqual([{ reason: "MISSING_MARKER", item: 2 }]);
    expect(parsed.malformedMarkers).toBe(1);
  });
});
