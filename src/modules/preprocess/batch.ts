/**
 * Batch prompt construction and parsing (pure functions).
 *
 * The word prompt is a three-line plain-text contract. Batches keep that
 * contract and only add `[[n]]` markers; JSON is avoided on purpose, because
 * an OpenAI-compatible gateway may ignore `response_format` entirely and then
 * a strict JSON parse would fail on every chunk.
 *
 * Anything malformed must return `null` — the caller retries the half-sized
 * chunk and finally falls back to one request per item. A parser that guesses
 * would risk storing the translation of item 3 under item 2.
 */

import { normalizeWordTranslation } from "../llm/format";

export interface BatchItem {
  word: string;
  sentence: string;
}

export interface ChunkOptions {
  /** Maximum items per request. */
  maxItems: number;
  /** Soft character budget of the whole user envelope. */
  maxChars: number;
  /** Account for a sentence only once when it is shared in the envelope. */
  sharedSentences?: boolean;
}

/** Keep the first-seen sentence order and the original order within a sentence. */
export function groupItemsBySentence<T extends BatchItem>(
  items: readonly T[],
): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(item.sentence);
    if (group) group.push(item);
    else groups.set(item.sentence, [item]);
  }
  return [...groups.values()].flat();
}

/** The built-in user template is the only one whose semantics we can rewrite. */
export function canShareSentences(userTemplate: string): boolean {
  return userTemplate === "Sentence: {sentence}\nSelected text: {text}";
}

/** Send each sentence once, with globally numbered words underneath it. */
export function buildSentenceBatchUser(items: readonly BatchItem[]): string {
  let previous: string | undefined;
  const lines: string[] = [];
  items.forEach((item, index) => {
    if (item.sentence !== previous) lines.push(`Sentence: ${item.sentence}`);
    lines.push(`[[${index + 1}]]`, `Selected text: ${item.word}`);
    previous = item.sentence;
  });
  return lines.join("\n");
}

/** Rough size of one item in the user envelope, label lines included. */
function itemChars(item: BatchItem): number {
  return item.sentence.length + item.word.length + 24;
}

/**
 * End index (exclusive) of the chunk that starts at `start`.
 *
 * This is the only walk over the queue: `chunkItems` materializes its result,
 * `countChunks` counts it and the preprocessing job reads one chunk at a time
 * with a cursor, so a preview can never disagree with what is actually sent.
 */
export function chunkEnd<T extends BatchItem>(
  items: readonly T[],
  start: number,
  options: ChunkOptions,
): number {
  const maxItems = Math.max(1, Math.floor(options.maxItems) || 1);
  const maxChars = Math.max(200, Math.floor(options.maxChars) || 6000);
  let end = start;
  let currentChars = 0;
  while (end < items.length) {
    const item = items[end];
    let size = itemChars(item);
    if (
      options.sharedSentences &&
      end > start &&
      items[end - 1].sentence === item.sentence
    ) {
      size -= item.sentence.length;
    }
    const wouldExceed =
      end > start &&
      (end - start >= maxItems || currentChars + size > maxChars);
    if (wouldExceed) {
      break;
    }
    currentChars += size;
    end += 1;
  }
  // An item larger than the budget still gets a chunk of its own instead of
  // being mixed with others.
  return end === start ? Math.min(items.length, start + 1) : end;
}

/**
 * Split items by count and by character budget. An item larger than the budget
 * gets a chunk of its own instead of being mixed with others.
 */
export function chunkItems<T extends BatchItem>(
  items: readonly T[],
  options: ChunkOptions,
): T[][] {
  const chunks: T[][] = [];
  let start = 0;
  while (start < items.length) {
    const end = chunkEnd(items, start, options);
    chunks.push(items.slice(start, end));
    start = end;
  }
  return chunks;
}

/** Number of requests `chunkItems` would produce, without building the arrays. */
export function countChunks<T extends BatchItem>(
  items: readonly T[],
  options: ChunkOptions,
): number {
  let chunks = 0;
  let start = 0;
  while (start < items.length) {
    start = chunkEnd(items, start, options);
    chunks += 1;
  }
  return chunks;
}

/**
 * Append the batch rules to the rendered system prompt.
 *
 * `expectedLines` comes from probing the template, so a custom one-line prompt
 * ("meaning only") batches correctly too.
 */
export function buildBatchSystem(
  system: string,
  expectedLines: number,
  sharedSentences = false,
): string {
  const lines = Math.max(1, Math.floor(expectedLines) || 1);
  // Only a template that answers with phonetic lines has labels to keep.
  const labelRule =
    lines >= 3
      ? "\n- Keep every label a single-item line carries, such as 美式音标： and\n  英式音标：. Never answer a labeled line with a bare /ipa/."
      : "";
  const example = [
    "[[1]]",
    "<line 1 of item 1>",
    ...Array.from(
      { length: lines - 1 },
      (_unused, index) => `<line ${index + 2} of item 1>`,
    ),
    "[[2]]",
    "<line 1 of item 2>",
    "...",
  ].join("\n");
  return `${system}

You will now receive several items at once. Apply the instructions above
independently to EACH item (its sentence disambiguates its selected text).
${sharedSentences ? "Each Sentence applies to all numbered selected texts following it, until the next Sentence. Return the numbered items in order." : ""}

Output format (strict):
${example}

Rules:
- Emit one block per item, in the given order. The marker line is exactly
  [[n]] and contains nothing else.
- Each block has exactly ${lines} line(s), the same shape as a single-item
  answer. Never add or drop a line because of what the item is.${labelRule}
- No blank lines, no numbering inside a block, no preamble, no commentary.
- Never merge or split items. A proper noun still gets all lines.
- Output plain text only.`;
}

/**
 * Build the user envelope from each item's rendered single-item prompt.
 *
 * Rendering `word.user` per item is what keeps a custom template working: the
 * batch layer only adds markers, never its own field labels.
 */
export function buildBatchUser(renderedUsers: readonly string[]): string {
  return renderedUsers
    .map((text, index) => `[[${index + 1}]]\n${text.trim()}`)
    .join("\n");
}

/** True when the template has no per-item variable in its system prompt. */
export function canBatch(systemTemplate: string): boolean {
  return !/\{\s*(text|word|sentence)\s*\}/i.test(systemTemplate ?? "");
}

/** Number of non-empty lines in a single-item answer. */
export function countAnswerLines(answer: string): number {
  return normalizeWordTranslation(answer ?? "")
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
}

const PHONETIC_RE = /\/[^/\n]+\//;
const US_LABEL = "美式音标";
const UK_LABEL = "英式音标";
/**
 * A line that is nothing but one slash-wrapped transcription.
 *
 * Batches routinely return `/əv/` instead of `美式音标：/əv/`: the content is
 * complete and correctly ordered, only the Chinese label is gone. Requiring the
 * label rejected such a block and sent the whole book through single requests.
 */
const BARE_PHONETIC_RE = /^\/[^/]+\/$/;

/** Structural information only. Never include a word, sentence or response text. */
export interface BatchParseFailure {
  reason:
    | "MARKER_COUNT"
    | "MARKER_ORDER"
    | "LINE_COUNT"
    | "MISSING_US_LABEL"
    | "MISSING_UK_LABEL"
    | "INVALID_US_IPA"
    | "INVALID_UK_IPA"
    | "EMPTY_TRANSLATION";
  actualItems: number;
  /** One-based position of the first mismatch, not a guessed word identity. */
  failedItem: number;
  actualMarker?: number;
  malformedMarkers?: number;
  rawLines?: number;
  normalizedLines?: number;
}

/**
 * One rejected item of an otherwise usable answer.
 *
 * `item` is the number the model was asked to echo, never a positional guess:
 * a missing marker therefore maps to exactly one item and leaves the accepted
 * ones untouched.
 */
export interface BatchItemFailure {
  reason:
    | "LINE_COUNT"
    | "MISSING_US_LABEL"
    | "MISSING_UK_LABEL"
    | "INVALID_US_IPA"
    | "INVALID_UK_IPA"
    | "EMPTY_TRANSLATION"
    | "MISSING_MARKER";
  /** One-based item number. */
  item: number;
  rawLines?: number;
  normalizedLines?: number;
}

export interface BatchParseResult {
  /** Normalized translation per zero-based item index; `null` when rejected. */
  translations: Array<string | null>;
  /**
   * Items that can be retried on their own. Empty when `fatal` is set or when
   * every item parsed.
   */
  failures: BatchItemFailure[];
  /** Real `[[n]]` markers found in the answer. */
  markerCount: number;
  /** Lines that looked like a marker but were not exactly `[[n]]`. */
  malformedMarkers: number;
  /** Markers were unusable, so nothing can be attributed to an item. */
  fatal?: BatchParseFailure;
}

/**
 * Parse a batched answer item by item.
 *
 * Markers must start at 1 and increase strictly, but they may be a prefix or
 * have gaps: a truncated answer then keeps its complete leading blocks and only
 * the missing items are retried. Out-of-order, duplicated or out-of-range
 * markers are rejected as a whole, because no block can be attributed safely.
 *
 * A three-line block whose phonetic lines lost their `美式音标：` / `英式音标：`
 * labels is accepted when both lines are still bare `/ipa/` transcriptions, and
 * the labels are restored. Models drop the labels far more often in batches than
 * they produce a wrong transcription, and rejecting those blocks is what kept
 * whole books on one request per word.
 */
export function parseBatchOutputItems(
  raw: string,
  count: number,
  expectedLines: number,
): BatchParseResult {
  const expected = Math.max(1, Math.floor(expectedLines) || 1);
  const total = Math.max(1, Math.floor(count) || 1);
  const text = (raw ?? "").replace(/\r\n?/g, "\n");
  const markerRe = /^[ \t]*\[\[(\d+)\]\][ \t]*$/gm;
  const markers: Array<{ index: number; end: number; number: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(text))) {
    markers.push({
      index: match.index,
      end: match.index + match[0].length,
      number: Number(match[1]),
    });
  }
  const malformedMarkers =
    (text.match(/^[ \t]*\[\[/gm)?.length ?? 0) - markers.length;
  const empty = (fatal?: BatchParseFailure): BatchParseResult => ({
    translations: Array<string | null>(total).fill(null),
    failures: [],
    markerCount: markers.length,
    malformedMarkers,
    ...(fatal ? { fatal } : {}),
  });
  const outOfRange = markers.some(
    (marker) => marker.number < 1 || marker.number > total,
  );
  const notIncreasing = markers.some(
    (marker, i) => i > 0 && marker.number <= markers[i - 1].number,
  );
  const startsAtOne = markers.length === 0 || markers[0].number === 1;
  if (outOfRange || notIncreasing || !startsAtOne) {
    // Keep the historical diagnostic fields: the first position whose marker
    // does not equal 1..n, or the first missing position when the count is short.
    const mismatch = markers.findIndex((marker, i) => marker.number !== i + 1);
    const index = mismatch < 0 ? Math.min(total, markers.length) : mismatch;
    return empty({
      reason: markers.length !== total ? "MARKER_COUNT" : "MARKER_ORDER",
      actualItems: markers.length,
      failedItem: index + 1,
      actualMarker: markers[index]?.number,
      malformedMarkers,
    });
  }

  const blocks = new Map<number, { start: number; end: number }>();
  markers.forEach((marker, i) => {
    blocks.set(marker.number, {
      start: marker.end,
      end: i + 1 < markers.length ? markers[i + 1].index : text.length,
    });
  });
  const lastNumber = markers.at(-1)?.number;
  const translations: Array<string | null> = Array<string | null>(total).fill(
    null,
  );
  const failures: BatchItemFailure[] = [];
  for (let item = 1; item <= total; item++) {
    const block = blocks.get(item);
    if (!block) {
      failures.push({ reason: "MISSING_MARKER", item });
      continue;
    }
    const rawLines = text
      .slice(block.start, block.end)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    // A model sometimes joins the three lines into one, which
    // `normalizeWordTranslation` is exactly what repairs; the single-item path
    // already relies on it, so the block is measured after the same
    // normalization. The raw lines still win when they already match, which
    // keeps a one-line template from being split by a phonetic label inside it.
    const normalizedLines = normalizeWordTranslation(rawLines.join("\n"))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const lines =
      normalizedLines.length === expected ? normalizedLines : rawLines;
    // A trailing "Hope this helps." after the last block is commentary, not a
    // dropped item; a short block is always a failure.
    const blockLines = item === lastNumber ? lines.slice(0, expected) : lines;
    if (blockLines.length !== expected) {
      failures.push({
        reason: "LINE_COUNT",
        item,
        rawLines: rawLines.length,
        normalizedLines: normalizedLines.length,
      });
      continue;
    }
    if (expected === 3) {
      const usLine = blockLines[1];
      const ukLine = blockLines[2];
      const usLabeled = usLine.includes(US_LABEL);
      const ukLabeled = ukLine.includes(UK_LABEL);
      if (usLabeled || ukLabeled) {
        // At least one label survived: keep the position-aware checks, so a
        // swapped or half-labeled block is rejected instead of being stored
        // under the wrong word.
        if (!usLabeled) {
          failures.push({ reason: "MISSING_US_LABEL", item });
          continue;
        }
        if (!PHONETIC_RE.test(usLine)) {
          failures.push({ reason: "INVALID_US_IPA", item });
          continue;
        }
        if (!ukLabeled) {
          failures.push({ reason: "MISSING_UK_LABEL", item });
          continue;
        }
        if (!PHONETIC_RE.test(ukLine)) {
          failures.push({ reason: "INVALID_UK_IPA", item });
          continue;
        }
      } else if (!BARE_PHONETIC_RE.test(usLine)) {
        failures.push({ reason: "INVALID_US_IPA", item });
        continue;
      } else if (!BARE_PHONETIC_RE.test(ukLine)) {
        failures.push({ reason: "INVALID_UK_IPA", item });
        continue;
      } else {
        // Both lines are bare transcriptions: the answer has every line in the
        // right place, only the Chinese labels are gone. Accept it and put the
        // labels back, because the popup and the cache expect them.
        blockLines[1] = `${US_LABEL}：${usLine}`;
        blockLines[2] = `${UK_LABEL}：${ukLine}`;
      }
    }
    const normalized = normalizeWordTranslation(blockLines.join("\n"));
    if (!normalized) {
      failures.push({ reason: "EMPTY_TRANSLATION", item });
      continue;
    }
    translations[item - 1] = normalized;
  }
  return {
    translations,
    failures,
    markerCount: markers.length,
    malformedMarkers,
  };
}

/**
 * All-or-nothing view of a batched answer.
 *
 * Kept for callers and tests that only need "usable or not"; the preprocessing
 * job uses `parseBatchOutputItems` so one bad item cannot discard the rest.
 */
export function parseBatchOutput(
  raw: string,
  count: number,
  expectedLines: number,
  onFailure?: (failure: BatchParseFailure) => void,
): string[] | null {
  const parsed = parseBatchOutputItems(raw, count, expectedLines);
  if (parsed.fatal) {
    onFailure?.(parsed.fatal);
    return null;
  }
  const first = parsed.failures[0];
  if (first) {
    onFailure?.({
      reason: first.reason === "MISSING_MARKER" ? "MARKER_COUNT" : first.reason,
      actualItems: parsed.markerCount,
      failedItem: first.item,
      rawLines: first.rawLines,
      normalizedLines: first.normalizedLines,
      malformedMarkers:
        first.reason === "MISSING_MARKER" ? parsed.malformedMarkers : undefined,
    });
    return null;
  }
  return parsed.translations as string[];
}
