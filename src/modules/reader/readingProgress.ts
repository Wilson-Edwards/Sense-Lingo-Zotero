import { config } from "../../../package.json";
import { getString } from "../../utils/locale";
import { log, warn } from "../../utils/logger";
import { getBooleanPref } from "../../utils/prefs";

// Native EPUB state uses shortened CFIs. reader.navigate needs the wrapper.
function validCFI(value: unknown): value is string {
  return typeof value === "string" && /^\/\d+\/[^()!]+!\/[^()]+$/.test(value);
}

interface Bookmark {
  latest: string;
  previous?: string;
}

const enabled = () => getBooleanPref("epubProgress", true);

class Bookmarks {
  private entries = new Map<string, Bookmark>();
  private path = PathUtils.join(
    Zotero.DataDirectory.dir,
    "sense-lingo-progress.json",
  );
  private writable = true;
  ready = this.load();
  private pending: Promise<void> = this.ready;

  private async load(): Promise<void> {
    try {
      if (!(await IOUtils.exists(this.path))) return;
      const data = JSON.parse(await IOUtils.readUTF8(this.path));
      for (const [id, value] of Object.entries(data) as [string, Bookmark][]) {
        if (validCFI(value?.latest)) {
          this.entries.set(id, {
            latest: value.latest,
            previous: validCFI(value.previous) ? value.previous : undefined,
          });
        }
      }
    } catch (error) {
      // Never overwrite an unreadable backup with an empty one.
      this.writable = false;
      warn("EPUB progress backup unavailable", error);
    }
  }

  get(id: string) {
    return this.entries.get(id);
  }

  save(id: string, latest: string, previous?: string): void {
    if (this.entries.get(id)?.latest === latest) return;
    this.entries.set(id, {
      latest,
      previous: previous === latest ? undefined : previous,
    });
    if (!this.writable) return;
    this.pending = this.pending
      .then(async () => {
        await IOUtils.writeUTF8(
          this.path,
          JSON.stringify(Object.fromEntries(this.entries)),
          {
            tmpPath: this.path + ".tmp",
            flush: true,
          },
        );
      })
      .catch((error) => warn("EPUB progress write failed", error));
  }

  flush() {
    return this.pending;
  }
}

// Private view fields are read-only here. Missing capabilities disable the
// startup correction instead of guessing a destination from a page number.
interface EpubView {
  initializedPromise: Promise<void>;
  _iframeWindow: Window;
  _options: { viewState?: { cfi?: string }; location?: unknown };
  _lastNavigationTime?: number;
  flow: {
    startCFI?: { toString(short: boolean): string };
  };
  getRange(cfi: string): unknown;
  pageMapping: {
    getPageIndex(range: unknown): number | null;
    getPageLabel(range: unknown): string | null;
  };
}

interface Reader {
  type: string;
  itemID: number;
  _iframeWindow: Window;
  _isTransient?(): boolean;
  _isUninitialized?: boolean;
  _internalReader: {
    _primaryView: EpubView;
    _state: { selectedAnnotationIDs?: string[]; splitType?: string };
  };
  navigate(location: { pageNumber: string }): Promise<void>;
}

interface ReaderEvent {
  reader: Reader;
  append(item: { label: string; onCommand(): void }): void;
}

function cfiAtTop(view: EpubView): string | undefined {
  const cfi = view.flow?.startCFI
    ?.toString(true)
    .replace(/^epubcfi\((.+)\)$/, "$1");
  return validCFI(cfi) ? cfi : undefined;
}

function page(view: EpubView, cfi: string) {
  const range = view.getRange(`epubcfi(${cfi})`);
  return range ? view.pageMapping.getPageIndex(range) : null;
}

function navigate(reader: Reader, cfi: string) {
  return reader.navigate({ pageNumber: `epubcfi(${cfi})` });
}

function synced(item: Zotero.Item): boolean {
  const settings = (
    Zotero as unknown as {
      SyncedSettings?: {
        getMetadata(id: number, key: string): { synced: boolean } | null;
      };
    }
  ).SyncedSettings;
  return (
    settings?.getMetadata(
      Zotero.Libraries.userLibraryID,
      item._getLastPageIndexSettingKey(),
    )?.synced !== false
  );
}

const inputs = ["pointerdown", "wheel", "keydown", "touchstart"];

/** Keep the opening position immutable until the reader receives real input. */
function watch(
  reader: Reader,
  item: Zotero.Item,
  store: Bookmarks,
  opening: boolean,
  remove: () => void,
) {
  const id = `${item.libraryID}:${item.key}`;
  const view = reader._internalReader._primaryView;
  const target = view._options.viewState?.cfi;
  const outer = reader._iframeWindow;
  const windows = new Set<Window>();
  let interacted = false;
  let closed = false;
  let previous: string | undefined;
  let ready = false;
  let corrected = false;
  let lastSeen: string | undefined;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const input = (e: Event) => {
    if (e.isTrusted) interacted = true;
  };
  const listen = (win: Window) => {
    if (!win || windows.has(win)) return;
    windows.add(win);
    for (const name of inputs) win.addEventListener(name, input, true);
  };
  function dispose() {
    if (closed) return;
    // The last input may still be inside Zotero's page-change debounce.
    try {
      if (interacted && !reader._isUninitialized) save();
    } catch (error) {
      warn("EPUB progress final capture failed", error);
    }
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    remove();
    for (const win of windows) {
      try {
        if (win === outer) win.removeEventListener("unload", dispose);
        for (const name of inputs) win.removeEventListener(name, input, true);
      } catch {
        // Zotero may have already destroyed the inner EPUB window.
      }
    }
  }
  function save() {
    if (!ready || closed || !enabled()) return;
    const cfi = cfiAtTop(view);
    // The notification identifies a file, which may have several open views.
    if (!cfi || cfi === lastSeen) return;
    lastSeen = cfi;
    if (interacted) store.save(id, cfi, previous);
  }

  async function check(lastNavigation?: number) {
    if (closed || corrected || reader._isUninitialized) return;
    const state = reader._internalReader._state;
    if (
      interacted ||
      !enabled() ||
      !validCFI(target) ||
      view._options.location ||
      state.selectedAnnotationIDs?.length ||
      state.splitType ||
      view._lastNavigationTime !== lastNavigation
    )
      return;
    const current = cfiAtTop(view);
    if (!current || current === target) return;
    // Zotero may already have queued a local write for the erroneous viewport.
    // A different synced position (or a different reader's move) takes priority.
    const native: unknown = item.getAttachmentLastPageIndex();
    if (native !== target && (native !== current || synced(item))) return;
    const from = page(view, current);
    const to = page(view, target);
    if (from == null || to == null || Math.abs(from - to) < 3) return;
    corrected = true;
    log("EPUB progress correcting startup position", {
      id,
      from: from + 1,
      to: to + 1,
    });
    await navigate(reader, target);
  }

  listen(outer);
  listen(view._iframeWindow);
  outer.addEventListener("unload", dispose);
  void Promise.all([view.initializedPromise, store.ready])
    .then(() => {
      if (closed || reader._isUninitialized) return;
      listen(view._iframeWindow);
      const backup = store.get(id);
      previous = backup?.latest ?? (validCFI(target) ? target : undefined);
      ready = true;
      if (!backup && previous && enabled()) store.save(id, previous);
      if (opening) {
        const lastNavigation = view._lastNavigationTime;
        // Fonts and images may shift the layout after the first paint.
        for (const delay of [800, 2500]) {
          timers.push(
            setTimeout(() => {
              void check(lastNavigation).catch((error) =>
                warn("EPUB progress check failed", error),
              );
            }, delay),
          );
        }
      }
      save();
    })
    .catch((error) => warn("EPUB progress setup failed", error));

  function menu(event: ReaderEvent) {
    if (!ready || !enabled()) return;
    const backup = store.get(id);
    if (!backup) return;
    const current = cfiAtTop(view);
    for (const cfi of new Set([backup.latest, backup.previous])) {
      if (!cfi || current === cfi) continue;
      const range = view.getRange(`epubcfi(${cfi})`);
      if (!range) continue;
      const label = view.pageMapping.getPageLabel(range) ?? "?";
      event.append({
        label: getString("progress-restore", { page: label }),
        onCommand: () => {
          if (closed || !enabled()) return;
          interacted = true;
          previous = current;
          void navigate(reader, cfi).catch((error) =>
            warn("EPUB progress restore failed", error),
          );
        },
      });
    }
  }
  return { dispose, save, menu };
}

export function registerReadingProgress(): () => Promise<void> {
  let store: Bookmarks | undefined;
  const readers = new Map<Reader, ReturnType<typeof watch>>();
  const api = Zotero.Reader as unknown as {
    _readers?: Reader[];
    registerEventListener(
      name: string,
      fn: (event: ReaderEvent) => void,
      plugin: string,
    ): void;
    unregisterEventListener(
      name: string,
      fn: (event: ReaderEvent) => void,
    ): void;
  };
  function attach(reader: Reader, opening: boolean) {
    try {
      if (
        reader.type !== "epub" ||
        reader._isTransient?.() ||
        readers.has(reader) ||
        !reader._internalReader?._primaryView ||
        !enabled()
      )
        return;
      const item = Zotero.Items.get(reader.itemID);
      if (!item) return;
      store ??= new Bookmarks();
      readers.set(
        reader,
        watch(reader, item, store, opening, () => readers.delete(reader)),
      );
    } catch (error) {
      warn("EPUB progress attach failed", error);
    }
  }
  const toolbar = ({ reader }: ReaderEvent) => attach(reader, true);
  const menu = (event: ReaderEvent) => {
    try {
      readers.get(event.reader)?.menu(event);
    } catch (error) {
      warn("EPUB progress menu failed", error);
    }
  };
  const observer = Zotero.Notifier.registerObserver(
    {
      notify(event: string, type, ids) {
        if (event !== "pageChange" || type !== "file") return;
        for (const [reader, session] of readers) {
          try {
            if (ids.some((id) => Number(id) === reader.itemID)) session.save();
          } catch (error) {
            warn("EPUB progress capture failed", error);
          }
        }
      },
    },
    ["file"],
    config.addonRef,
  );
  api.registerEventListener("renderToolbar", toolbar, config.addonID);
  api.registerEventListener("createViewContextMenu", menu, config.addonID);
  // Re-enabling the plugin mid-session must not move existing readers.
  for (const reader of api._readers ?? []) attach(reader, false);
  return async () => {
    api.unregisterEventListener("renderToolbar", toolbar);
    api.unregisterEventListener("createViewContextMenu", menu);
    Zotero.Notifier.unregisterObserver(observer);
    for (const session of readers.values()) session.dispose();
    await store?.flush();
  };
}
