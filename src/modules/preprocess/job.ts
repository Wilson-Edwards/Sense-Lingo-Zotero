/**
 * Preprocessing job: EPUB -> candidates -> batched LLM calls -> SQLite.
 *
 * One job runs at a time (`activeJob`). Every network call is bounded by the
 * provider's own timeout, every chunk is written in its own transaction, and a
 * cancellation aborts requests, rate-limit waits and retry backoff while the
 * serialized write queue keeps an interrupted run consistent and resumable.
 */

import { chatCompletion, LlmError, type ChatResult } from "../llm/client";
import { normalizeWordTranslation } from "../llm/format";
import { isConfigured } from "../llm/providers";
import { getProfile, profileIdForLang } from "../llm/prompt";
import { renderPrompt } from "../llm/render";
import {
  getEpubSections,
  getItemLanguage,
  getItemTitle,
} from "../reader/textSource";
import {
  getCacheDb,
  existingEntryKeys,
  getMeta,
  putEntries,
  saveAttachmentState,
  setMeta,
  type CacheEntryInput,
} from "../cache/db";
import { promptHash } from "../cache/keys";
import {
  getBooleanPref,
  getNumberPref,
  getStringPref,
} from "../../utils/prefs";
import { getString } from "../../utils/locale";
import { log, warn } from "../../utils/logger";
import { readSettings, type PluginSettings } from "../translate";
import { resolveWebApis } from "../llm/runtime";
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
  parseBatchOutputItems,
  type BatchItemFailure,
  type BatchParseFailure,
} from "./batch";
import {
  extractCandidates,
  normalizePreprocessLanguageFilter,
  type PreprocessSection,
} from "./extract";

/** Rough character budget per request, after the item-count limit. */
const BATCH_MAX_CHARS = 6000;
/**
 * Completion budget per batch item.
 *
 * On a gateway that always reasons (Command Code answers `reasoning: {enabled:
 * false}` with the same amount of thinking), the thinking phase is billed
 * against `max_tokens` first: measured on `deepseek/deepseek-v4.1-flash`, one
 * three-line item costs 300-500 tokens, so 120 per item spends the whole budget
 * on reasoning and the answer arrives empty.
 */
const BATCH_TOKENS_PER_ITEM = 400;
/** Floor for one request; a reasoning word prompt regularly needs more than 1k. */
const MIN_REQUEST_TOKENS = 2048;
/** A batch of reasoning answers outlives the click-translation timeout. */
const BATCH_TIMEOUT_BASE_MS = 20_000;
const BATCH_TIMEOUT_PER_ITEM_MS = 3_000;
const WRITE_SAVE_WINDOW_MS = 1000;
const MAX_REQUEST_ATTEMPTS = 3;
/** Stop instead of burning tokens on a provider that keeps failing per item. */
const MAX_CONSECUTIVE_FAILURES = 3;
/**
 * One word may be retried across a shared envelope, the standard envelope,
 * batch splits and a single request, but the total number of
 * logical attempts stays bounded. Eight covers halving the largest configured
 * batch (100 → 50 → 25 → 13 → 7 → 4 → 2 → 1) before the single-item attempt.
 */
const MAX_ITEM_ATTEMPTS = 8;
/** Shared-context batches that must fail in a row before a cooldown. */
const SHARED_FAILURE_LIMIT = 3;
/** Longer than one request window, so in-flight work drains first. */
const SHARED_COOLDOWN_MS = 60_000;
/** Items in the small batch that tests sharing after a cooldown. */
const SHARED_PROBE_ITEMS = 2;
/** Successful batches needed before the batch size grows by one item. */
const BATCH_RECOVERY_STREAK = 5;
/**
 * Successful single requests needed before a degraded job asks for two items
 * again.
 *
 * `shrinkBatch()` stops at one item, and a one-item chunk is always sent as a
 * single request, so `noteBatchSuccess` can never raise the size again: without
 * this counter a format error early in a book pins the rest of it to one
 * request per word. Same step as `BATCH_RECOVERY_STREAK`, for the same reason:
 * recover slowly enough that a probe failure costs two items, not a batch.
 */
const SINGLE_RECOVERY_STREAK = 5;
/** Successful requests needed before the concurrency cap grows by one. */
const CONCURRENCY_RECOVERY_STREAK = 10;
const SLOT_POLL_MS = 100;
/** A local write is retried before the model is ever asked again. */
const MAX_WRITE_ATTEMPTS = 2;

interface JobItem {
  word: string;
  wordKey: string;
  sentence: string;
  sentenceKey: string;
  /** The single-item user message for this word. */
  userPrompt: string;
}

type EnvelopeMode = "shared" | "standard";

/** How one chunk is sent and parsed. */
interface ChunkRoute {
  /** One shared `Sentence` block, or one rendered prompt per item. */
  envelope: EnvelopeMode;
  /** This is the small batch that tests a cooled-down shared envelope. */
  probe: boolean;
}

interface ChunkItemFailure {
  reason: BatchItemFailure["reason"];
  /** One-based position inside the chunk. */
  item: number;
  rawLines?: number;
  normalizedLines?: number;
}

interface BatchOutcome {
  /** Parsed translation per chunk item; `null` when the item was rejected. */
  translations: Array<string | null>;
  failures: ChunkItemFailure[];
  /** No item could be attributed (unusable markers or answer). */
  fatal: boolean;
}

type RequestResult = ChatResult & { attempt: number; maxTokens: number };

interface BatchLogContext {
  attachment: number;
  jobId: number;
  batchId: string;
  parentBatchId?: string;
  sharedSentences: boolean;
  expectedItems: number;
  expectedLines: number;
  splitDepth: number;
  probe: boolean;
}

/** Numbers only: never a word, sentence, prompt or translation. */
interface PreprocessStats {
  startedAt: number;
  requests: number;
  failures: number;
  retries: number;
  usageResponses: number;
  usageMissing: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
  sharedBatches: number;
  standardBatches: number;
  probeRequests: number;
  singleRequests: number;
  parseFailures: number;
  partialBatches: number;
  sharedFallbacks: number;
  splitBatches: number;
  /** Times a job degraded to one item per request tried a two-item batch. */
  recoveryProbes: number;
  written: number;
  rejectedItems: number;
}

function createStats(): PreprocessStats {
  return {
    startedAt: Date.now(),
    requests: 0,
    failures: 0,
    retries: 0,
    usageResponses: 0,
    usageMissing: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    reasoningTokens: 0,
    sharedBatches: 0,
    standardBatches: 0,
    probeRequests: 0,
    singleRequests: 0,
    parseFailures: 0,
    partialBatches: 0,
    sharedFallbacks: 0,
    splitBatches: 0,
    recoveryProbes: 0,
    written: 0,
    rejectedItems: 0,
  };
}

export interface PreprocessOptions {
  /** Ask for confirmation before spending tokens (default true). */
  confirm?: boolean;
}

export type PreprocessResult =
  | { status: "done"; done: number; failed: number }
  | { status: "paused"; done: number; failed: number; reason?: string }
  | { status: "cancelled"; done: number; failed: number }
  | { status: "not-started"; reason: string }
  | { status: "failed"; reason: string };

/** A safe, read-only snapshot for task-management UI. */
export interface ActivePreprocessProgress {
  attachmentID: number;
  total: number;
  done: number;
  failed: number;
}

let activeJob: PreprocessJob | null = null;
const progressListeners = new Set<() => void>();

function emitProgress(): void {
  for (const listener of progressListeners) {
    try {
      listener();
    } catch (e) {
      warn("preprocessing progress listener failed", e);
    }
  }
}

/** Subscribe to job lifecycle/progress without polling the cache database. */
export function subscribePreprocessProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

export function isJobRunning(): boolean {
  return activeJob !== null;
}

export function getActiveJobProgress(): ActivePreprocessProgress | null {
  return activeJob?.progressSnapshot() ?? null;
}

export function cancelActiveJob(): void {
  activeJob?.cancel();
}

/** Entry point for the menu, the settings pane and the auto-run hook. */
export async function startPreprocess(
  attachmentItemID: number,
  options: PreprocessOptions = {},
): Promise<PreprocessResult> {
  if (activeJob) {
    warn("a preprocessing job is already running");
    return { status: "not-started", reason: "busy" };
  }
  const job = new PreprocessJob(attachmentItemID, options);
  activeJob = job;
  emitProgress();
  try {
    return await job.run();
  } catch (e) {
    warn("preprocessing job failed", e);
    return await job.markFailed(e);
  } finally {
    activeJob = null;
    emitProgress();
  }
}

class PreprocessJob {
  private readonly attachmentItemID: number;
  private readonly confirmFirst: boolean;

  private cancelled = false;
  private readonly abortController = createJobAbortController();
  private readonly limiter = new RequestStartLimiter(() =>
    getNumberPref("prefetchDelayMs", 200),
  );
  /** Set when a fatal provider/database error makes continuing pointless. */
  private stoppedReason: string | null = null;

  private settings: PluginSettings | null = null;
  /** Raw system template, also what `promptHash` must keep hashing. */
  private systemTemplate = "";
  private userTemplate = "";
  private targetLang = "zh-CN";
  private sourceLang = "auto";
  private profileId = "word";
  private itemTitle = "";
  private promptSignature = "";
  private batchEnabled = false;
  /** User preference: share one sentence across its words in a batch. */
  private shareSentencePreference = true;
  /** Active envelope; temporarily disabled after repeated parse failures. */
  private shareSentenceBatches = false;
  private sharedDisabledUntil = 0;
  private sharedProbePending = false;
  private consecutiveSharedFailures = 0;
  private expectedLines = 0;
  /** Configured items per request, and the currently effective (shrinking) one. */
  private configuredBatchSize = 12;
  private currentBatchSize = 12;
  private batchSuccessStreak = 0;
  /** Single successes since the last shrink; only counts at size 1. */
  private singleSuccessStreak = 0;
  private configuredConcurrency = 2;
  private concurrencyLimit = 2;
  private activeChunks = 0;
  /** Shared "no request may start before" timestamp for 429 / 5xx backoff. */
  private cooldownUntil = 0;
  private successStreak = 0;
  /** Logical attempts per word+sentence, across every route. */
  private readonly itemAttempts = new Map<string, number>();
  /** Items already written or given up, so a retry cannot count twice. */
  private readonly settledItems = new Set<string>();
  private readonly stats = createStats();
  /** Ordered work list plus a cursor, so a chunk never rescans the rest. */
  private queued: JobItem[] = [];
  private queueCursor = 0;
  private readonly jobId = Date.now();
  private batchSequence = 0;

  private total = 0;
  private doneCount = 0;
  private failedCount = 0;
  private consecutiveFailures = 0;
  private signature = "";
  private bookChars = 0;

  private progress: Zotero.ProgressWindow | null = null;
  private progressItem: _ZoteroTypes.ItemProgress | null = null;
  private lastProgressAt = 0;
  private lastProgressDone = 0;

  private writeQueue: Promise<void> = Promise.resolve();

  constructor(attachmentItemID: number, options: PreprocessOptions) {
    this.attachmentItemID = attachmentItemID;
    this.confirmFirst = options.confirm !== false;
  }

  cancel(): void {
    this.cancelled = true;
    this.abortController?.abort();
    emitProgress();
  }

  async markFailed(error: unknown): Promise<PreprocessResult> {
    const reason = describeError(error);
    this.stoppedReason = reason;
    // Once a durable job record exists, never leave it looking "running" after
    // an unexpected extraction/database exception.
    if (this.signature) {
      try {
        await this.finish("failed");
      } catch (stateError) {
        warn("failed to persist preprocessing failure", stateError);
      }
    }
    return { status: "failed", reason };
  }

  progressSnapshot(): ActivePreprocessProgress {
    return {
      attachmentID: this.attachmentItemID,
      total: this.total,
      done: this.doneCount,
      failed: this.failedCount,
    };
  }

  async run(): Promise<PreprocessResult> {
    const settings = readSettings();
    if (!settings.cacheEnabled) {
      this.notifyError(getString("prefetch-need-cache"));
      return { status: "not-started", reason: "cache-disabled" };
    }
    if (!settings.useContext) {
      this.notifyError(getString("prefetch-need-context"));
      return { status: "not-started", reason: "context-disabled" };
    }
    // The preprocessing provider can be its own; without a key every request
    // would fail the same way, so say it once up front.
    if (!isConfigured(settings.prefetchProvider)) {
      this.notifyError(getString("prefetch-need-provider"));
      return { status: "not-started", reason: "provider-not-configured" };
    }
    const languageProfileId = profileIdForLang(
      settings.profiles,
      "word",
      getItemLanguage(this.attachmentItemID),
    );
    const profile = getProfile(
      settings.profiles,
      languageProfileId ?? settings.wordProfileId,
      "word",
    );
    this.settings = settings;
    this.systemTemplate = profile.profile.system;
    this.userTemplate = profile.profile.user;
    this.targetLang = settings.targetLang;
    this.sourceLang = settings.sourceLang;
    this.profileId = profile.profileId;
    this.promptSignature = promptHash(
      this.systemTemplate,
      this.userTemplate,
      this.targetLang,
    );
    this.configuredBatchSize = Math.max(
      1,
      getNumberPref("prefetchBatchSize", 12),
    );
    this.configuredConcurrency = Math.max(
      1,
      Math.min(8, getNumberPref("prefetchConcurrency", 2)),
    );
    this.concurrencyLimit = this.configuredConcurrency;
    this.batchEnabled =
      this.configuredBatchSize > 1 && canBatch(this.systemTemplate);
    this.currentBatchSize = this.batchEnabled ? this.configuredBatchSize : 1;
    this.shareSentencePreference = getBooleanPref(
      "prefetchShareSentences",
      true,
    );

    const item = this.readAttachment();
    if (!item) {
      this.notifyError(getString("prefetch-not-epub"));
      return { status: "not-started", reason: "not-epub" };
    }
    this.itemTitle = getItemTitle(this.attachmentItemID);

    const sections = await getEpubSections(this.attachmentItemID);
    if (!sections?.length) {
      this.notifyError(getString("prefetch-no-text"));
      return { status: "not-started", reason: "no-text" };
    }

    const items = this.buildItems(sections);
    this.total = items.length;
    if (!this.total) {
      this.notifyError(getString("prefetch-no-entries"));
      return { status: "done", done: 0, failed: 0 };
    }

    const db = await getCacheDb();
    if (!db) {
      this.notifyError(getString("prefetch-no-db"));
      return { status: "not-started", reason: "database-unavailable" };
    }

    this.bookChars = textLength(sections);
    this.signature = await this.signatureOf(this.bookChars);
    const planned = this.total;
    const existing = await existingEntryKeys({
      attachmentID: this.attachmentItemID,
      promptHash: this.promptSignature,
      targetLang: this.targetLang,
    });
    const pending = items.filter(
      (entry) => !existing.has(`${entry.wordKey}\u0000${entry.sentenceKey}`),
    );
    // Count only candidates that actually exist. `existing` can also contain
    // click-time rows (and rows of words this sampling plan skipped), which made
    // the progress look complete before the job had translated anything.
    this.doneCount = planned - pending.length;

    if (!pending.length) {
      // Everything is already cached: no confirmation and no request at all,
      // but still show the usual summary so the menu action is not silent.
      this.openProgress();
      await this.finish("done");
      return { status: "done", done: this.doneCount, failed: this.failedCount };
    }

    // The preview is read-only and runs after the cache lookup, so it shows the
    // real hits and the missing items' chunk count. No task state is written and
    // no probe request is sent before the user agrees.
    if (
      this.confirmFirst &&
      !this.confirm({
        planned,
        existing: this.doneCount,
        pending: pending.length,
        requests: this.estimateRequests(
          pending,
          this.batchEnabled &&
            this.shareSentencePreference &&
            canShareSentences(this.userTemplate),
        ),
      })
    ) {
      return { status: "not-started", reason: "declined" };
    }

    this.openProgress();

    await saveAttachmentState({
      attachmentID: this.attachmentItemID,
      state: "running",
      signature: this.signature,
      textLength: this.bookChars,
      total: planned,
      done: this.doneCount,
      failed: 0,
      updatedAt: Date.now(),
    });
    emitProgress();

    log("preprocess job", {
      jobId: this.jobId,
      attachment: this.attachmentItemID,
      provider: settings.prefetchProvider.provider,
      planned,
      pending: pending.length,
      batch: this.batchEnabled,
      shareSentences: this.shareSentencePreference,
    });

    let processing = pending;
    if (this.batchEnabled) {
      const probe = await this.probeExpectedLines(processing[0]);
      if (!probe?.lines) {
        this.batchEnabled = false;
        this.currentBatchSize = 1;
        warn("batching disabled: the template's line count is unstable");
      } else {
        this.expectedLines = probe.lines;
        if (probe.translation) {
          await this.write(
            [processing[0]],
            [normalizeWordTranslation(probe.translation)],
          );
          processing = processing.slice(1);
        }
      }
    }

    if (this.cancelled) {
      await this.finish("paused");
      return {
        status: "cancelled",
        done: this.doneCount,
        failed: this.failedCount,
      };
    }

    const shareSentences =
      this.batchEnabled &&
      this.shareSentencePreference &&
      canShareSentences(this.userTemplate);
    this.shareSentenceBatches = shareSentences;
    this.buildQueue(processing, shareSentences);

    await this.runQueue();
    await this.finish(this.cancelled || this.stoppedReason ? "paused" : "done");
    if (this.cancelled) {
      return {
        status: "cancelled",
        done: this.doneCount,
        failed: this.failedCount,
      };
    }
    if (this.stoppedReason) {
      return {
        status: "paused",
        done: this.doneCount,
        failed: this.failedCount,
        reason: this.stoppedReason,
      };
    }
    return { status: "done", done: this.doneCount, failed: this.failedCount };
  }

  // ---------------------------------------------------------------- extraction

  private readAttachment(): Zotero.Item | null {
    try {
      const item = Zotero.Items.get(this.attachmentItemID);
      if (
        !item ||
        !item.isAttachment() ||
        item.attachmentContentType !== "application/epub+zip"
      ) {
        return null;
      }
      return item;
    } catch (e) {
      warn("failed to read attachment", this.attachmentItemID, e);
      return null;
    }
  }

  private buildItems(sections: readonly PreprocessSection[]): JobItem[] {
    const settings = this.settings;
    if (!settings) {
      return [];
    }
    const candidates = extractCandidates(sections, {
      maxSentenceChars: settings.maxSentenceChars,
      maxSentencesPerWord: getNumberPref("prefetchMaxSentencesPerWord", 3),
      languageFilter: normalizePreprocessLanguageFilter(
        getStringPref("prefetchLanguageFilter", "system"),
      ),
      // "system" historically meant the UI locale. The target language is a
      // better signal: it filters already-translated passages regardless of
      // the language Zotero itself happens to use.
      systemLocale: settings.targetLang,
      fullPreprocess: getBooleanPref("prefetchFullPreprocess", false),
    });
    return candidates.map((candidate) => ({
      word: candidate.word,
      wordKey: candidate.wordKey,
      sentence: candidate.sentence,
      sentenceKey: candidate.sentenceKey,
      userPrompt: renderPrompt(
        this.userTemplate,
        this.promptVars(candidate.word, candidate.sentence),
      ),
    }));
  }

  /** Variables for one word; unknown `{tokens}` stay untouched. */
  private promptVars(word: string, sentence: string): Record<string, string> {
    return {
      text: word,
      word,
      sentence,
      prevSentence: "",
      nextSentence: "",
      targetLang: this.targetLang,
      sourceLang: this.sourceLang,
      selectionType: "word",
      itemTitle: this.itemTitle,
    };
  }

  /** Render the system prompt for one item, or an empty per-item context. */
  private renderSystem(word = "", sentence = ""): string {
    return renderPrompt(this.systemTemplate, this.promptVars(word, sentence));
  }

  private async signatureOf(length: number): Promise<string> {
    let modified = 0;
    let name = "";
    try {
      const item = Zotero.Items.get(this.attachmentItemID);
      if (item) {
        modified = (await item.attachmentModificationTime) ?? 0;
        name = item.attachmentFilename ?? "";
      }
    } catch {
      // A missing file still lets the job run; the signature is informational.
    }
    return `${modified}|${name}|${length}`;
  }

  // --------------------------------------------------------------- interaction

  /**
   * Request count for the missing items only, with the configured batch size.
   *
   * Shrinking after a truncated answer, retries and the line-count probe can
   * only add requests, so this is a floor and the message says so.
   */
  private estimateRequests(
    items: readonly JobItem[],
    shareSentences: boolean,
  ): number {
    if (!this.batchEnabled) {
      return items.length;
    }
    return countChunks(shareSentences ? groupItemsBySentence(items) : items, {
      maxItems: this.configuredBatchSize,
      maxChars: BATCH_MAX_CHARS,
      sharedSentences: shareSentences,
    });
  }

  private confirm(counts: {
    planned: number;
    existing: number;
    pending: number;
    requests: number;
  }): boolean {
    const message = getString("prefetch-confirm", {
      planned: String(counts.planned),
      existing: String(counts.existing),
      pending: String(counts.pending),
      requests: String(counts.requests),
    });
    try {
      return Zotero.getMainWindow().confirm(message);
    } catch {
      return true;
    }
  }

  private notifyError(message: string): void {
    warn("preprocessing aborted:", message);
    try {
      const progress = new Zotero.ProgressWindow({ closeOnClick: true });
      progress.changeHeadline(getString("prefetch-headline"));
      progress.addDescription(message);
      progress.show();
      progress.startCloseTimer(6000);
    } catch {
      // Progress window is a convenience; the log already has the reason.
    }
  }

  private openProgress(): void {
    try {
      const progress = new Zotero.ProgressWindow({ closeOnClick: false });
      progress.changeHeadline(getString("prefetch-headline"));
      progress.show();
      this.progress = progress;
      this.progressItem = new progress.ItemProgress(
        "chrome://zotero/skin/tick.png",
        getString("prefetch-progress", {
          done: String(this.doneCount),
          total: String(this.total),
        }),
      );
    } catch (e) {
      warn("failed to open progress window", e);
    }
  }

  private updateProgress(force = false): void {
    const item = this.progressItem;
    if (!item) {
      return;
    }
    const now = Date.now();
    if (
      !force &&
      now - this.lastProgressAt < WRITE_SAVE_WINDOW_MS &&
      this.doneCount - this.lastProgressDone < 10
    ) {
      return;
    }
    this.lastProgressAt = now;
    this.lastProgressDone = this.doneCount;
    try {
      item.setText(
        getString("prefetch-progress", {
          done: String(this.doneCount),
          total: String(this.total),
        }),
      );
      item.setProgress(Math.round((this.doneCount / this.total) * 100));
    } catch {
      // The user may have closed the progress window.
    }
  }

  private async finish(state: "done" | "paused" | "failed"): Promise<void> {
    // No cache deletion can start while the job is active, but still make the
    // state transition explicitly wait for every queued row/state write.
    await this.writeQueue;
    await saveAttachmentState({
      attachmentID: this.attachmentItemID,
      state,
      signature: this.signature,
      textLength: this.bookChars,
      total: this.total,
      done: this.doneCount,
      failed: this.failedCount,
      expectedLines: this.expectedLines || undefined,
      updatedAt: Date.now(),
    });
    this.updateProgress(true);
    const summary = this.stoppedReason
      ? getString("prefetch-paused-error", { reason: this.stoppedReason })
      : getString("prefetch-summary", {
          done: String(this.doneCount),
          total: String(this.total),
          failed: String(this.failedCount),
        });
    try {
      this.progress?.changeHeadline(summary);
      this.progress?.startCloseTimer(8000);
    } catch {
      // Nothing to do when the window is gone.
    }
    log("preprocess finished", state, summary);
    this.logUsageSummary(state);
    emitProgress();
  }

  /**
   * One aggregate line with numbers only.
   *
   * It answers "what did this run cost and where did it spend extra requests"
   * without ever containing a word, a sentence, a prompt or a translation.
   */
  private logUsageSummary(state: "done" | "paused" | "failed"): void {
    const stats = this.stats;
    const responses = stats.usageResponses + stats.usageMissing;
    const totalTokens =
      stats.totalTokens || stats.promptTokens + stats.completionTokens;
    const envelopeBatches = stats.sharedBatches + stats.standardBatches;
    const ratio = (value: number, base: number): number | null =>
      base ? Number((value / base).toFixed(3)) : null;
    log("preprocess usage summary", {
      jobId: this.jobId,
      attachment: this.attachmentItemID,
      state,
      planned: this.total,
      done: this.doneCount,
      failed: this.failedCount,
      written: stats.written,
      elapsedMs: Date.now() - stats.startedAt,
      requests: stats.requests,
      retries: stats.retries,
      retryShare: ratio(stats.retries, stats.requests),
      requestFailures: stats.failures,
      usageResponses: stats.usageResponses,
      usageMissing: stats.usageMissing,
      usageCoverage: ratio(stats.usageResponses, responses),
      promptTokens: stats.promptTokens,
      completionTokens: stats.completionTokens,
      totalTokens,
      cachedPromptTokens: stats.cachedPromptTokens,
      reasoningTokens: stats.reasoningTokens,
      tokensPer1000Written: stats.written
        ? Math.round((totalTokens / stats.written) * 1000)
        : null,
      sharedBatches: stats.sharedBatches,
      standardBatches: stats.standardBatches,
      sharedCoverage: ratio(stats.sharedBatches, envelopeBatches),
      probeRequests: stats.probeRequests,
      singleRequests: stats.singleRequests,
      singleFallbackRatio: ratio(stats.singleRequests, stats.requests),
      parseFailures: stats.parseFailures,
      partialBatches: stats.partialBatches,
      rejectedItems: stats.rejectedItems,
      sharedFallbacks: stats.sharedFallbacks,
      splitBatches: stats.splitBatches,
      recoveryProbes: stats.recoveryProbes,
    });
  }

  // -------------------------------------------------------------------- batching

  /** Probe how many lines one answer of this template has, so batches match. */
  private async probeExpectedLines(
    sample: JobItem,
  ): Promise<{ lines: number; translation?: string } | null> {
    const key = `expectedLines:${this.promptSignature}`;
    const stored = Number(await getMeta(key));
    if (Number.isInteger(stored) && stored > 0) {
      return { lines: stored };
    }
    try {
      this.recordItemAttempts([sample]);
      const result = await this.requestSingle(sample, "probe");
      const lines = countAnswerLines(result);
      if (lines > 0) {
        await setMeta(key, String(lines));
        return { lines, translation: result };
      }
    } catch (e) {
      if (isCancelledError(e)) {
        this.cancelled = true;
      } else if (this.isFatal(e)) {
        this.stoppedReason = describeError(e);
      }
    }
    return null;
  }

  /**
   * Provider config for one request.
   *
   * `allowThinking` exists because some gateways answer "empty response
   * content" (or HTTP 500) when a reasoning model is asked to skip its
   * reasoning phase; the last retry therefore drops the no-thinking hint.
   */
  private providerConfig(maxTokens: number, allowThinking = false) {
    if (!this.settings) {
      throw new LlmError("NOT_CONFIGURED", "settings not loaded");
    }
    const provider = this.settings.prefetchProvider;
    return {
      ...provider,
      stream: false,
      disableThinking: allowThinking ? false : provider.disableThinking,
      maxTokens: Math.max(provider.maxTokens, maxTokens),
    };
  }

  /**
   * Run one request with backoff.
   *
   * Rate limits, 5xx, network timeouts and empty completions are worth a retry;
   * auth failures and bad requests are not. The budget doubles on every attempt:
   * an empty answer is usually the reasoning phase spending the whole
   * `max_tokens` before the first output token, and dropping the no-thinking
   * hint (the last attempt does that too) changes nothing on gateways that
   * ignore the field.
   */
  private async requestWithRetry(
    maxTokens: number,
    messages: Parameters<typeof chatCompletion>[0]["messages"],
    items: readonly JobItem[],
    mode: "probe" | "single" | BatchLogContext,
  ) {
    const batch = typeof mode === "string" ? undefined : mode;
    const context = batch ?? {
      attachment: this.attachmentItemID,
      batchId: this.nextBatchId(),
    };
    const timeoutMs = batch ? this.batchTimeout(items.length) : undefined;
    const attempts = MAX_REQUEST_ATTEMPTS;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const config = this.providerConfig(
        maxTokens * 2 ** (attempt - 1),
        attempt === attempts,
      );
      try {
        await this.limiter.wait(this.abortController?.signal);
        // A 429 or a 5xx pauses every worker, not only this request.
        await this.waitForCooldown();
        if (this.cancelled) {
          throw new LlmError("ABORTED", "Request was cancelled");
        }
        this.stats.requests += 1;
        if (attempt > 1) {
          this.stats.retries += 1;
        }
        const debug = getBooleanPref("debug", true);
        const requestContext = {
          ...context,
          attempt,
          mode: batch ? "batch" : mode,
        };
        const response = await chatCompletion({
          config,
          messages,
          requestLog: debug
            ? {
                label: "preprocess request",
                context: {
                  ...requestContext,
                  items: items.map(({ word, sentence }, index) => ({
                    item: index + 1,
                    word,
                    sentence,
                  })),
                },
              }
            : undefined,
          // The answer is what proves a rejected item's format; the words are
          // already in the request line, so only their count is repeated here.
          responseLog: debug
            ? {
                label: "preprocess response",
                context: { ...requestContext, items: items.length },
              }
            : undefined,
          timeoutMs,
          signal: this.abortController?.signal,
        });
        this.noteRequestSuccess();
        this.recordUsage(response);
        this.logRequestUsage(batch, mode, config, items, attempt, response);
        return { ...response, attempt, maxTokens: config.maxTokens };
      } catch (e) {
        lastError = e;
        this.stats.failures += 1;
        this.recordErrorUsage(e);
        if (e instanceof LlmError && e.status === 429) {
          this.noteRateLimit();
        }
        const retry =
          isRetryableError(e) && !this.cancelled && attempt < attempts;
        const wait = retry
          ? Math.max(
              retryDelay(attempt),
              e instanceof LlmError ? (e.retryAfterMs ?? 0) : 0,
            )
          : undefined;
        if (wait !== undefined) {
          // Everyone waits for the same moment instead of retrying together.
          this.blockAllUntil(wait);
        }
        if (batch && e instanceof LlmError && !isCancelledError(e)) {
          // Never log e.detail here: malformed JSON can contain the raw reply.
          warn(
            isBatchParseError(e)
              ? "batch parse failed"
              : "batch request failed",
            {
              ...batch,
              provider: config.provider,
              model: config.model,
              attempt,
              maxTokens: config.maxTokens,
              code: e.code,
              reason: e.responseIssue ?? e.code,
              status: e.status,
              finishReason: e.completion?.finishReason ?? null,
              completionTokens:
                e.completion?.usage?.completionTokens ??
                e.completion?.completionTokens ??
                null,
              promptTokens: e.completion?.usage?.promptTokens ?? null,
              retryInMs: wait,
            },
          );
        }
        if (wait === undefined) throw e;
        if (!batch) {
          warn(
            `request failed (attempt ${attempt}/${attempts}), retrying in ${wait}ms`,
            describeError(e),
          );
        }
        await abortableSleep(wait, this.abortController?.signal);
      }
    }
    throw lastError;
  }

  /** One single-item request; used for probes and for the fallback path. */
  private async requestSingle(
    item: JobItem,
    mode: "probe" | "single" = "single",
  ): Promise<string> {
    if (mode === "probe") {
      this.stats.probeRequests += 1;
    } else {
      this.stats.singleRequests += 1;
    }
    const response = await this.requestWithRetry(
      MIN_REQUEST_TOKENS,
      [
        {
          role: "system",
          content: this.renderSystem(item.word, item.sentence),
        },
        { role: "user", content: item.userPrompt },
      ],
      [item],
      mode,
    );
    return response.content;
  }

  private nextBatchId(): string {
    return `${this.jobId}-${++this.batchSequence}`;
  }

  /** Per-request usage and timing; identifiers and numbers only. */
  private logRequestUsage(
    batch: BatchLogContext | undefined,
    mode: "probe" | "single" | BatchLogContext,
    config: { model: string },
    items: readonly JobItem[],
    attempt: number,
    response: ChatResult,
  ): void {
    const usage = response.usage;
    log("preprocess usage", {
      jobId: this.jobId,
      batchId: batch?.batchId ?? null,
      parentBatchId: batch?.parentBatchId ?? null,
      attempt,
      mode: batch ? "batch" : mode,
      envelope: batch ? (batch.sharedSentences ? "shared" : "standard") : null,
      probe: batch?.probe ?? false,
      model: config.model,
      items: items.length,
      sentences: new Set(items.map((item) => item.sentence)).size,
      elapsedMs: response.elapsedMs,
      finishReason: response.finishReason ?? null,
      promptTokens: usage?.promptTokens ?? null,
      completionTokens:
        usage?.completionTokens ?? response.completionTokens ?? null,
      totalTokens: usage?.totalTokens ?? null,
      cachedPromptTokens: usage?.cachedPromptTokens ?? null,
      reasoningTokens: usage?.reasoningTokens ?? null,
    });
  }

  /** Usage is unknown, not zero, when the provider omits it. */
  private recordUsage(response: ChatResult): void {
    if (!response.usage) {
      this.stats.usageMissing += 1;
      return;
    }
    this.addUsage(response.usage);
  }

  private recordErrorUsage(error: unknown): void {
    if (error instanceof LlmError && error.completion?.usage) {
      this.addUsage(error.completion.usage);
      return;
    }
    this.stats.usageMissing += 1;
  }

  private addUsage(usage: NonNullable<ChatResult["usage"]>): void {
    this.stats.usageResponses += 1;
    this.stats.promptTokens += usage.promptTokens ?? 0;
    this.stats.completionTokens += usage.completionTokens ?? 0;
    this.stats.totalTokens += usage.totalTokens ?? 0;
    this.stats.cachedPromptTokens += usage.cachedPromptTokens ?? 0;
    this.stats.reasoningTokens += usage.reasoningTokens ?? 0;
  }

  private noteRequestSuccess(): void {
    this.successStreak += 1;
    if (this.successStreak < CONCURRENCY_RECOVERY_STREAK) {
      return;
    }
    this.successStreak = 0;
    if (this.concurrencyLimit < this.configuredConcurrency) {
      this.concurrencyLimit += 1;
      log("preprocess concurrency restored", {
        limit: this.concurrencyLimit,
      });
    }
  }

  private noteRateLimit(): void {
    this.successStreak = 0;
    const next = Math.max(1, this.concurrencyLimit - 1);
    if (next !== this.concurrencyLimit) {
      this.concurrencyLimit = next;
      warn("preprocess concurrency reduced", { limit: next });
    }
  }

  private async waitForCooldown(): Promise<void> {
    const wait = this.cooldownUntil - Date.now();
    if (wait > 0) {
      await abortableSleep(wait, this.abortController?.signal);
    }
  }

  private blockAllUntil(ms: number): void {
    this.cooldownUntil = Math.max(
      this.cooldownUntil,
      Date.now() + Math.max(0, ms),
    );
  }

  /**
   * One batch request plus item-level parsing.
   *
   * A parse result is returned, never thrown by the parser: the caller keeps
   * every verified item, retries only the rejected ones and shrinks the next
   * batch when the answer was truncated. Provider failures (auth, network,
   * rate limit) still throw after the retries.
   */
  private async requestBatchDetailed(
    items: readonly JobItem[],
    route: ChunkRoute,
    batch: BatchLogContext,
  ): Promise<{ outcome: BatchOutcome; response: RequestResult }> {
    const system = buildBatchSystem(
      this.renderSystem(),
      this.expectedLines,
      route.envelope === "shared",
    );
    const user =
      route.envelope === "shared"
        ? buildSentenceBatchUser(items)
        : buildBatchUser(items.map((item) => item.userPrompt));
    const response = await this.requestWithRetry(
      Math.max(MIN_REQUEST_TOKENS, BATCH_TOKENS_PER_ITEM * items.length),
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      items,
      batch,
    );

    const parsed = parseBatchOutputItems(
      response.content,
      items.length,
      this.expectedLines,
    );
    const outcome: BatchOutcome = {
      translations: parsed.translations,
      failures: parsed.failures,
      fatal: Boolean(parsed.fatal),
    };
    const markerCount = parsed.markerCount;
    const malformedMarkers = parsed.malformedMarkers;
    const ignoredLines = 0;
    const fatal: BatchParseFailure | undefined = parsed.fatal;

    const first = outcome.failures[0];
    if (outcome.fatal || first) {
      this.warnBatchParseFailure(batch, response, {
        fatal,
        first,
        failures: outcome.failures.length,
        markerCount,
        malformedMarkers,
        ignoredLines,
      });
    }
    return { outcome, response };
  }

  /** One structural warning per answer; never the answer itself. */
  private warnBatchParseFailure(
    batch: BatchLogContext,
    response: RequestResult,
    detail: {
      fatal?: BatchParseFailure;
      first?: ChunkItemFailure;
      failures: number;
      markerCount: number;
      malformedMarkers: number;
      ignoredLines: number;
    },
  ): void {
    const { fatal, first } = detail;
    warn("batch parse failed", {
      ...batch,
      provider: this.settings?.prefetchProvider.provider,
      model: this.settings?.prefetchProvider.model,
      attempt: response.attempt,
      maxTokens: response.maxTokens,
      finishReason: response.finishReason ?? null,
      completionTokens: response.completionTokens ?? null,
      promptTokens: response.usage?.promptTokens ?? null,
      responseChars: response.content.length,
      elapsedMs: response.elapsedMs,
      reason: fatal?.reason ?? first?.reason ?? "MISSING_ITEM",
      failedItem: fatal?.failedItem ?? first?.item ?? 1,
      actualItems: fatal?.actualItems ?? detail.markerCount,
      expectedItems: batch.expectedItems,
      expectedLines: this.expectedLines,
      failedItems: detail.failures,
      malformedMarkers: fatal?.malformedMarkers ?? detail.malformedMarkers,
      actualMarker: fatal?.actualMarker,
      rawLines: fatal?.rawLines ?? first?.rawLines,
      normalizedLines: fatal?.normalizedLines ?? first?.normalizedLines,
      ignoredLines: detail.ignoredLines,
    });
  }

  /** A batch of `count` reasoning answers is slower than one click request. */
  private batchTimeout(count: number): number {
    const base = this.settings?.prefetchProvider.timeoutMs ?? 30_000;
    return Math.max(
      base,
      BATCH_TIMEOUT_BASE_MS + BATCH_TIMEOUT_PER_ITEM_MS * count,
    );
  }

  // --------------------------------------------------------------------- chunks

  private async runQueue(): Promise<void> {
    const worker = async (): Promise<void> => {
      while (!this.cancelled && !this.stoppedReason) {
        if (!(await this.acquireSlot())) {
          return;
        }
        try {
          const chunk = this.takeChunk();
          if (!chunk.length) {
            return;
          }
          await this.handleChunk(chunk, 0);
          this.updateProgress();
          // Hand the main thread back so the UI keeps painting between chunks.
          await abortableSleep(0, this.abortController?.signal).catch(
            () => undefined,
          );
        } finally {
          this.activeChunks -= 1;
        }
      }
    };
    const workers = Math.min(
      this.configuredConcurrency,
      Math.max(1, this.queued.length - this.queueCursor),
    );
    await Promise.all(Array.from({ length: workers }, worker));
  }

  /**
   * Pull the next chunk with the *current* batch size.
   *
   * A fixed chunk list could not shrink after a truncated answer, so the queue
   * is chunked lazily: `currentBatchSize` is read for every request. The cursor
   * only walks the next chunk instead of re-chunking every remaining item.
   */
  private takeChunk(): JobItem[] {
    if (this.queueCursor >= this.queued.length) {
      return [];
    }
    const end = chunkEnd(this.queued, this.queueCursor, {
      maxItems: this.currentBatchSize,
      maxChars: BATCH_MAX_CHARS,
      sharedSentences: this.shareSentenceBatches,
    });
    const chunk = this.queued.slice(this.queueCursor, end);
    this.queueCursor = end;
    return chunk;
  }

  /**
   * Replace the queue and rewind the cursor.
   *
   * The array is assigned, never spread into `splice(...)`: a full-book plan has
   * six figures of items and a call with that many arguments can exceed the
   * runtime's argument limit.
   */
  private buildQueue(items: readonly JobItem[], shareSentences: boolean): void {
    this.queued = shareSentences ? groupItemsBySentence(items) : items.slice();
    this.queueCursor = 0;
  }

  /**
   * Wait until a worker slot is free.
   *
   * Reducing `concurrencyLimit` after a 429 therefore also parks workers that
   * already started this job; polling is enough because chunks take seconds.
   */
  private async acquireSlot(): Promise<boolean> {
    while (this.activeChunks >= this.concurrencyLimit) {
      if (this.cancelled || this.stoppedReason) {
        return false;
      }
      try {
        await abortableSleep(SLOT_POLL_MS, this.abortController?.signal);
      } catch {
        return false;
      }
    }
    this.activeChunks += 1;
    return true;
  }

  private async handleChunk(
    chunk: JobItem[],
    depth: number,
    parentBatchId?: string,
    forcedRoute?: ChunkRoute,
  ): Promise<void> {
    if (this.cancelled || this.stoppedReason || !chunk.length) {
      return;
    }
    // Items that spent every allowed attempt are settled here instead of
    // entering yet another route.
    const usable: JobItem[] = [];
    for (const item of chunk) {
      if (this.isItemExhausted(item)) {
        this.giveUp(item);
      } else {
        usable.push(item);
      }
    }
    if (!usable.length) {
      return;
    }
    if (usable.length !== chunk.length) {
      await this.handleChunk(usable, depth, parentBatchId, forcedRoute);
      return;
    }

    if (!this.batchEnabled || chunk.length === 1) {
      await this.handleIndividually(chunk);
      return;
    }

    const route = forcedRoute ?? this.routeFor();
    if (!forcedRoute && route.probe && chunk.length > SHARED_PROBE_ITEMS) {
      // The cooldown ended: test sharing on a small batch before using it again.
      const probe = chunk.slice(0, SHARED_PROBE_ITEMS);
      const rest = chunk.slice(SHARED_PROBE_ITEMS);
      await this.handleBatchChunk(probe, depth, parentBatchId, route);
      await this.handleChunk(rest, depth, parentBatchId);
      return;
    }
    await this.handleBatchChunk(chunk, depth, parentBatchId, route);
  }

  /**
   * Pick the envelope for one chunk.
   *
   * Sharing only pauses after repeated parse failures, and the small probe
   * batch after the cooldown is the only place it comes back.
   */
  private routeFor(): ChunkRoute {
    let envelope: EnvelopeMode = "standard";
    let probe = false;
    if (this.shareSentenceBatches) {
      if (!this.sharedProbePending) {
        envelope = "shared";
      } else if (Date.now() >= this.sharedDisabledUntil) {
        // The caller splits a large probe into `SHARED_PROBE_ITEMS` first.
        envelope = "shared";
        probe = true;
      }
    }
    return { envelope, probe };
  }

  private async handleBatchChunk(
    chunk: JobItem[],
    depth: number,
    parentBatchId: string | undefined,
    route: ChunkRoute,
  ): Promise<void> {
    if (this.cancelled || this.stoppedReason || !chunk.length) {
      return;
    }
    // A shared chunk can exceed the per-item envelope budget after a fallback;
    // split it before sending, exactly as the old planner did.
    if (route.envelope === "standard") {
      const parts = chunkItems(chunk, {
        maxItems: chunk.length,
        maxChars: BATCH_MAX_CHARS,
      });
      if (parts.length > 1) {
        this.stats.splitBatches += 1;
        for (const part of parts) {
          await this.handleChunk(part, depth, parentBatchId, route);
        }
        return;
      }
    }

    this.recordItemAttempts(chunk);
    const batch: BatchLogContext = {
      attachment: this.attachmentItemID,
      jobId: this.jobId,
      batchId: this.nextBatchId(),
      parentBatchId,
      sharedSentences: route.envelope === "shared",
      expectedItems: chunk.length,
      expectedLines: this.expectedLines,
      splitDepth: depth,
      probe: route.probe,
    };
    if (route.envelope === "shared") {
      this.stats.sharedBatches += 1;
    } else {
      this.stats.standardBatches += 1;
    }

    let outcome: BatchOutcome;
    let response: RequestResult;
    try {
      const result = await this.requestBatchDetailed(chunk, route, batch);
      outcome = result.outcome;
      response = result.response;
    } catch (e) {
      await this.handleBatchError(e, chunk, depth, batch, route);
      return;
    }

    if (outcome.fatal || outcome.failures.length) {
      this.stats.parseFailures += 1;
    }
    if (outcome.fatal) {
      await this.fallbackAfterParseFailure(chunk, depth, batch, route);
      return;
    }

    const acceptedItems: JobItem[] = [];
    const acceptedTranslations: string[] = [];
    const rejected: JobItem[] = [];
    outcome.translations.forEach((translation, index) => {
      if (translation) {
        acceptedItems.push(chunk[index]);
        acceptedTranslations.push(translation);
      } else {
        rejected.push(chunk[index]);
      }
    });
    if (outcome.failures.length) {
      this.stats.rejectedItems += outcome.failures.length;
      if (acceptedItems.length) {
        this.stats.partialBatches += 1;
      }
    }
    if (!acceptedItems.length) {
      // Nothing verifiable: change protocol or shrink before spending one
      // request per item.
      await this.fallbackAfterParseFailure(chunk, depth, batch, route);
      return;
    }
    await this.write(acceptedItems, acceptedTranslations);
    this.noteBatchSuccess(route, response);
    if (rejected.length) {
      // Accepted items are stored and never resent; only the rejected numbers
      // go back through the established three-line protocol.
      await this.handleChunk(rejected, depth + 1, batch.batchId, {
        envelope: "standard",
        probe: false,
      });
    }
  }

  private async handleBatchError(
    error: unknown,
    chunk: JobItem[],
    depth: number,
    batch: BatchLogContext,
    route: ChunkRoute,
  ): Promise<void> {
    if (isCancelledError(error)) {
      this.cancelled = true;
      return;
    }
    if (isBatchParseError(error)) {
      // The body arrived but carried no usable marker structure (invalid JSON
      // or an empty answer): retry this chunk through the next cheapest route.
      this.stats.parseFailures += 1;
      await this.fallbackAfterParseFailure(chunk, depth, batch, route);
      return;
    }
    // 5xx / network / timeout / 429 after every retry: keep the progress that
    // is already in SQLite and pause instead of hammering a broken provider or
    // switching every word to its own request.
    this.stopForError(error);
  }

  /**
   * Keep the failure where it happened.
   *
   * A shared-format error retries this chunk with the standard envelope and
   * leaves the next chunk shared. Only a standard three-line batch that still
   * fails is split in half, and a single item finally falls back to one
   * request.
   */
  private async fallbackAfterParseFailure(
    chunk: JobItem[],
    depth: number,
    batch: BatchLogContext,
    route: ChunkRoute,
  ): Promise<void> {
    if (route.envelope === "shared") {
      this.noteSharedFailure();
      this.stats.sharedFallbacks += 1;
      await this.handleChunk(chunk, depth, batch.batchId, {
        envelope: "standard",
        probe: false,
      });
      return;
    }
    if (chunk.length > 1) {
      this.shrinkBatch();
      this.stats.splitBatches += 1;
      const middle = Math.ceil(chunk.length / 2);
      const forced: ChunkRoute = {
        envelope: "standard",
        probe: false,
      };
      await this.handleChunk(
        chunk.slice(0, middle),
        depth + 1,
        batch.batchId,
        forced,
      );
      await this.handleChunk(
        chunk.slice(middle),
        depth + 1,
        batch.batchId,
        forced,
      );
      return;
    }
    await this.handleIndividually(chunk);
  }

  private noteBatchSuccess(route: ChunkRoute, response: RequestResult): void {
    if (route.envelope === "shared") {
      this.consecutiveSharedFailures = 0;
      if (this.sharedProbePending) {
        this.sharedProbePending = false;
        this.sharedDisabledUntil = 0;
        log("shared-sentence batches recovered");
      }
    }
    this.batchSuccessStreak += 1;
    if (this.batchSuccessStreak >= BATCH_RECOVERY_STREAK) {
      this.batchSuccessStreak = 0;
      if (
        this.batchEnabled &&
        this.currentBatchSize < this.configuredBatchSize
      ) {
        this.currentBatchSize += 1;
        log("preprocess batch size restored", {
          batchSize: this.currentBatchSize,
        });
      }
    }
    if (response.finishReason === "length") {
      // Some items parsed, but the answer was cut off: shrink the next batch.
      this.shrinkBatch();
    }
  }

  /**
   * Count a stored single-item answer as evidence that the format works.
   *
   * A job degraded to one item per request is otherwise a dead end: `takeChunk`
   * hands out one item, `handleChunk` sends it through `handleIndividually`, and
   * `noteBatchSuccess` never runs. After `SINGLE_RECOVERY_STREAK` successes the
   * next chunk is asked for two items — either the batch format works again and
   * `noteBatchSuccess` keeps raising the size, or the probe fails once and
   * `shrinkBatch` puts it straight back to one.
   *
   * Nothing is counted while the size is above one (a one-item tail chunk is not
   * a degradation) or when batching is off altogether.
   */
  private noteSingleSuccess(): void {
    if (
      !this.batchEnabled ||
      this.configuredBatchSize <= 1 ||
      this.currentBatchSize !== 1
    ) {
      return;
    }
    this.singleSuccessStreak += 1;
    if (this.singleSuccessStreak < SINGLE_RECOVERY_STREAK) {
      return;
    }
    this.singleSuccessStreak = 0;
    this.batchSuccessStreak = 0;
    this.currentBatchSize = 2;
    this.stats.recoveryProbes += 1;
    log("preprocess batch recovery probing", {
      batchSize: this.currentBatchSize,
      singleSuccesses: SINGLE_RECOVERY_STREAK,
    });
  }

  private shrinkBatch(): void {
    const next = Math.max(1, Math.floor(this.currentBatchSize / 2));
    if (next !== this.currentBatchSize) {
      this.currentBatchSize = next;
      this.batchSuccessStreak = 0;
      // A failure just proved the previous size wrong; restart the climb from
      // single requests instead of probing again immediately.
      this.singleSuccessStreak = 0;
      warn("preprocess batch size reduced", { batchSize: next });
    }
  }

  private noteSharedFailure(): void {
    this.consecutiveSharedFailures += 1;
    if (this.consecutiveSharedFailures < SHARED_FAILURE_LIMIT) {
      return;
    }
    this.sharedProbePending = true;
    this.sharedDisabledUntil = Date.now() + SHARED_COOLDOWN_MS;
    warn("shared-sentence batches paused", {
      failures: this.consecutiveSharedFailures,
      cooldownMs: SHARED_COOLDOWN_MS,
    });
  }

  private itemKey(item: JobItem): string {
    return `${item.wordKey}\u0000${item.sentenceKey}`;
  }

  private recordItemAttempts(items: readonly JobItem[]): void {
    for (const item of items) {
      const key = this.itemKey(item);
      this.itemAttempts.set(key, (this.itemAttempts.get(key) ?? 0) + 1);
    }
  }

  private isItemExhausted(item: JobItem): boolean {
    return (
      (this.itemAttempts.get(this.itemKey(item)) ?? 0) >= MAX_ITEM_ATTEMPTS
    );
  }

  private giveUp(item: JobItem): void {
    const key = this.itemKey(item);
    if (this.settledItems.has(key)) {
      return;
    }
    this.settledItems.add(key);
    this.failedCount += 1;
    this.updateProgress();
    emitProgress();
  }

  private async handleIndividually(chunk: readonly JobItem[]): Promise<void> {
    for (const item of chunk) {
      if (this.cancelled || this.stoppedReason) {
        return;
      }
      if (this.isItemExhausted(item)) {
        this.giveUp(item);
        continue;
      }
      this.recordItemAttempts([item]);
      try {
        const raw = await this.requestSingle(item);
        await this.write([item], [normalizeWordTranslation(raw)]);
        this.noteSingleSuccess();
      } catch (e) {
        if (isCancelledError(e)) {
          this.cancelled = true;
          return;
        }
        // A failed answer is not evidence the batch format works.
        this.singleSuccessStreak = 0;
        if (this.isFatal(e)) {
          this.stopForError(e);
          return;
        }
        this.giveUp(item);
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          this.stopForError(e);
          return;
        }
      }
    }
  }

  private async write(
    items: readonly JobItem[],
    translations: readonly string[],
  ): Promise<void> {
    const rows: CacheEntryInput[] = items.map((item, index) => ({
      attachmentID: this.attachmentItemID,
      wordKey: item.wordKey,
      word: item.word,
      sentenceKey: item.sentenceKey,
      sentence: item.sentence,
      translation: translations[index],
      promptHash: this.promptSignature,
      targetLang: this.targetLang,
      profileId: this.profileId,
      model: this.settings?.prefetchProvider.model ?? "",
      source: "preprocess",
    }));
    let written = 0;
    await this.enqueueWrite(async () => {
      // A failed local write is a database problem, not a translation
      // problem: retry the same rows before the model is ever asked again.
      for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
        written = await putEntries(rows);
        if (written >= rows.length) {
          break;
        }
      }
      this.doneCount += written;
      this.failedCount += rows.length - written;
      this.stats.written += written;
      // Settle every row: written rows must never be requested again, and a
      // failed row has already had its local retries.
      for (const item of items) {
        this.settledItems.add(this.itemKey(item));
      }
      // Keep the durable task list useful after an interrupted run as well as
      // while it is open in Preferences. This shares the existing serialised
      // SQLite write queue with cache rows, so state cannot outrun the data.
      await saveAttachmentState({
        attachmentID: this.attachmentItemID,
        state: "running",
        signature: this.signature,
        textLength: this.bookChars,
        total: this.total,
        done: this.doneCount,
        failed: this.failedCount,
        expectedLines: this.expectedLines || undefined,
        updatedAt: Date.now(),
      });
    });
    if (written > 0) {
      this.consecutiveFailures = 0;
    }
    this.updateProgress();
    emitProgress();
  }

  /** Writes are serialised: one SQLite connection handles one transaction. */
  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private stopForError(error: unknown): void {
    this.stoppedReason = describeError(error);
    warn("preprocessing paused", this.stoppedReason);
  }

  private isFatal(error: unknown): boolean {
    return (
      error instanceof LlmError &&
      (error.code === "HTTP" ||
        error.code === "NETWORK" ||
        error.code === "TIMEOUT" ||
        error.code === "NOT_CONFIGURED")
    );
  }
}

/** Serializes request starts while leaving requests themselves concurrent. */
class RequestStartLimiter {
  private queue: Promise<void> = Promise.resolve();
  private nextStartAt = 0;

  constructor(private readonly intervalMs: () => number) {}

  async wait(signal?: AbortSignal): Promise<void> {
    let release = (): void => undefined;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const waitMs = Math.max(0, this.nextStartAt - Date.now());
      await abortableSleep(waitMs, signal);
      if (signal?.aborted) {
        throw new LlmError("ABORTED", "Request was cancelled");
      }
      this.nextStartAt = Date.now() + Math.max(0, this.intervalMs());
    } finally {
      release();
    }
  }
}

/** Empty / unparsable body: retry smaller instead of aborting the job. */
function isBatchParseError(error: unknown): boolean {
  return (
    error instanceof LlmError &&
    (error.code === "PARSE" || error.code === "EMPTY")
  );
}

/**
 * Failures that are worth another request.
 *
 * A 5xx or an empty completion is usually transient (or caused by a reasoning
 * model refusing to answer without its thinking phase), while 400/401/403 mean
 * the request itself must change.
 */
function isRetryableError(error: unknown): boolean {
  if (!(error instanceof LlmError)) {
    return false;
  }
  if (error.code === "NETWORK" || error.code === "TIMEOUT") {
    return true;
  }
  if (error.code === "EMPTY") {
    return true;
  }
  if (error.code !== "HTTP") {
    return false;
  }
  const status = error.status ?? 0;
  return (
    status === 0 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

/** Exponential backoff with a little jitter so parallel retries spread out. */
function retryDelay(attempt: number): number {
  const base = Math.max(500, getNumberPref("prefetchDelayMs", 200));
  const wait = Math.min(8000, base * 2 ** (attempt - 1));
  return wait + Math.floor(Math.random() * 250);
}

function createJobAbortController(): AbortController | null {
  return (
    resolveWebApis()?.createAbortController() ??
    (typeof AbortController === "function" ? new AbortController() : null)
  );
}

function isCancelledError(error: unknown): boolean {
  return error instanceof LlmError && error.code === "ABORTED";
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new LlmError("ABORTED", "Request was cancelled"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new LlmError("ABORTED", "Request was cancelled"));
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function describeError(error: unknown): string {
  if (error instanceof LlmError) {
    if (error.code === "HTTP") {
      return `${error.status ?? ""} ${error.detail ?? error.message}`.trim();
    }
    return `${error.code}: ${error.message}`;
  }
  return (error as Error)?.message ?? String(error);
}

function textLength(sections: readonly PreprocessSection[]): number {
  return sections.reduce((sum, section) => sum + section.text.length, 0);
}
