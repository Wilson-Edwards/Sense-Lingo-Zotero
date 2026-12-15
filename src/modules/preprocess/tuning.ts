/**
 * Per-provider pacing settings for whole-book pre-translation (pure functions).
 *
 * Batches per request, parallelism and the minimum gap between requests are
 * properties of the *provider*, not of the plugin: a subscription with a tight
 * RPM cap and a pay-as-you-go gateway want different values. They are therefore
 * archived per provider id, exactly like `providerConfigs` archives credentials:
 * the flat prefs always describe the provider that is active right now, and
 * this map keeps the ones that are not.
 */

import {
  NUMERIC_PREF_SCHEMA,
  normalizeNumberPref,
  type NumericPrefKey,
} from "../../utils/prefs";
import { PROVIDER_IDS, type ProviderId } from "../llm/providers";

export interface PrefetchTuning {
  /** Items merged into one request (`prefetchBatchSize`). */
  batchSize: number;
  /** Requests in flight (`prefetchConcurrency`). */
  concurrency: number;
  /** Minimum gap between request starts, in ms (`prefetchDelayMs`). */
  delayMs: number;
  /** Representative sentences kept per word (`prefetchMaxSentencesPerWord`). */
  maxSentencesPerWord: number;
}

/** The pref that stores each field; the pane reads and writes through this. */
export const PREFETCH_TUNING_FIELDS = {
  batchSize: "prefetchBatchSize",
  concurrency: "prefetchConcurrency",
  delayMs: "prefetchDelayMs",
  maxSentencesPerWord: "prefetchMaxSentencesPerWord",
} as const satisfies Record<keyof PrefetchTuning, NumericPrefKey>;

/** Saved values per provider, keyed by provider id. */
export type PrefetchTuningMap = Partial<Record<ProviderId, PrefetchTuning>>;

/** Defaults come from the numeric schema, so there is one source of truth. */
export function defaultPrefetchTuning(): PrefetchTuning {
  return {
    batchSize: NUMERIC_PREF_SCHEMA.prefetchBatchSize.defaultValue,
    concurrency: NUMERIC_PREF_SCHEMA.prefetchConcurrency.defaultValue,
    delayMs: NUMERIC_PREF_SCHEMA.prefetchDelayMs.defaultValue,
    maxSentencesPerWord:
      NUMERIC_PREF_SCHEMA.prefetchMaxSentencesPerWord.defaultValue,
  };
}

/**
 * Clamp one record.
 *
 * A missing or unusable field falls back to the schema default rather than to
 * whatever the other provider is using, so a provider's entry stays meaningful
 * on its own.
 */
export function normalizePrefetchTuning(value: unknown): PrefetchTuning {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    batchSize: normalizeNumberPref("prefetchBatchSize", raw.batchSize),
    concurrency: normalizeNumberPref("prefetchConcurrency", raw.concurrency),
    delayMs: normalizeNumberPref("prefetchDelayMs", raw.delayMs),
    maxSentencesPerWord: normalizeNumberPref(
      "prefetchMaxSentencesPerWord",
      raw.maxSentencesPerWord,
    ),
  };
}

/** All-default values are not worth storing: absent already means "defaults". */
function isDefaultTuning(tuning: PrefetchTuning): boolean {
  const defaults = defaultPrefetchTuning();
  return (Object.keys(defaults) as Array<keyof PrefetchTuning>).every(
    (key) => tuning[key] === defaults[key],
  );
}

function writeEntry(
  map: PrefetchTuningMap,
  provider: ProviderId,
  tuning: PrefetchTuning,
): void {
  if (isDefaultTuning(tuning)) {
    delete map[provider];
  } else {
    map[provider] = tuning;
  }
}

/**
 * Read the `prefetchTuning` pref.
 *
 * Stored as JSON because pref values are limited to int/bool/string and we need
 * one record per provider. Malformed data is dropped instead of throwing, so a
 * hand-edited about:config entry can never break the settings pane or a job.
 */
export function parsePrefetchTuning(
  raw: string | null | undefined,
): PrefetchTuningMap {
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
  const map: PrefetchTuningMap = {};
  for (const id of PROVIDER_IDS) {
    if (!(id in record)) {
      continue;
    }
    writeEntry(map, id, normalizePrefetchTuning(record[id]));
  }
  return map;
}

/** Serialize for storage; all-default entries are dropped, an empty map is "". */
export function serializePrefetchTuning(map: PrefetchTuningMap): string {
  const cleaned: PrefetchTuningMap = {};
  for (const id of PROVIDER_IDS) {
    const values = map[id];
    if (values) {
      writeEntry(cleaned, id, normalizePrefetchTuning(values));
    }
  }
  return Object.keys(cleaned).length ? JSON.stringify(cleaned) : "";
}

export interface PrefetchTuningSwitch {
  /** Map with `from` parked and `to` removed (it becomes the active provider). */
  stored: PrefetchTuningMap;
  /** Values the new active provider should use. */
  active: PrefetchTuning;
}

/**
 * Park the active values under `from` and load the ones `to` should use.
 *
 * The active provider is deliberately not kept in the map a second time — its
 * values live in the flat prefs the job reads, which is also what makes the
 * switch atomic for the runtime.
 */
export function switchPrefetchTuning(
  stored: PrefetchTuningMap,
  from: ProviderId,
  to: ProviderId,
  active: PrefetchTuning,
): PrefetchTuningSwitch {
  const next: PrefetchTuningMap = { ...stored };
  writeEntry(next, from, normalizePrefetchTuning(active));
  const values = next[to] ?? defaultPrefetchTuning();
  delete next[to];
  return { stored: next, active: values };
}
