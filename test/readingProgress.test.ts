import { afterEach, describe, expect, it, vi } from "vitest";
import { registerReadingProgress } from "../src/modules/reader/readingProgress";

const saved = "/6/30!/4/148/1:0";
const early = "/6/14!/4/62/4/4/2/1:0";
const near = "/6/30!/4/146/1:0";
const pages = new Map([
  [saved, 261],
  [early, 29],
  [near, 260],
]);
const locationFor = (cfi: string) => ({ pageNumber: `epubcfi(${cfi})` });

function fixture(
  options: { existing?: boolean; file?: string; disabled?: boolean } = {},
) {
  vi.useFakeTimers();
  const input = new Map<string, (e: { isTrusted: boolean }) => void>();
  const win = {
    addEventListener: (key: string, fn: (e: { isTrusted: boolean }) => void) =>
      input.set(key, fn),
    removeEventListener: (key: string) => input.delete(key),
  };
  const pos = { top: early, native: saved, synced: true };
  const view = {
    _iframeWindow: win,
    initializedPromise: Promise.resolve(),
    _options: { viewState: { cfi: saved }, location: undefined as unknown },
    _lastNavigationTime: 123,
    flow: { startCFI: { toString: () => locationFor(pos.top).pageNumber } },
    getRange: (cfi: string) => cfi.slice(8, -1),
    pageMapping: {
      getPageIndex: (range: string) => pages.get(range) ?? null,
      getPageLabel: (range: string) => String((pages.get(range) ?? 0) + 1),
    },
  };
  const reader = {
    type: "epub",
    itemID: 536,
    _iframeWindow: win,
    _internalReader: {
      _primaryView: view,
      _state: { selectedAnnotationIDs: [] as string[] },
    },
    navigate: vi.fn(async () => {}),
  };
  const commands: { onCommand: () => void }[] = [];
  const event = {
    reader,
    append: (command: (typeof commands)[number]) => commands.push(command),
  };
  const listeners = new Map<string, (e: typeof event) => void>();
  let notify: (event: string, type: string, ids: number[]) => void;
  const write = vi.fn(async () => 1);
  vi.stubGlobal("PathUtils", { join: (...parts: string[]) => parts.join("/") });
  vi.stubGlobal("IOUtils", {
    exists: async () => !!options.file,
    readUTF8: async () => options.file,
    writeUTF8: write,
  });
  vi.stubGlobal("Zotero", {
    DataDirectory: { dir: "/tmp" },
    Libraries: { userLibraryID: 1 },
    Prefs: {
      get: (key: string) => key.endsWith(".epubProgress") && !options.disabled,
    },
    Reader: {
      _readers: options.existing ? [reader] : [],
      registerEventListener: (name: string, fn: (e: typeof event) => void) =>
        listeners.set(name, fn),
      unregisterEventListener: (name: string) => listeners.delete(name),
    },
    Notifier: {
      registerObserver: (observer: { notify: typeof notify }) => {
        notify = observer.notify;
        return "observer";
      },
      unregisterObserver: vi.fn(),
    },
    SyncedSettings: { getMetadata: () => ({ synced: pos.synced }) },
    Items: {
      get: () => ({
        libraryID: 1,
        key: "BOOK",
        getAttachmentLastPageIndex: () => pos.native,
        _getLastPageIndexSettingKey: () => "key",
      }),
    },
  });
  const dispose = registerReadingProgress();
  const render = () => listeners.get("renderToolbar")!(event);
  render();
  return {
    pos,
    reader,
    view,
    commands,
    dispose,
    render,
    write,
    input,
    listeners,
    change: () => notify("pageChange", "file", [536]),
    menu: () => listeners.get("createViewContextMenu")!(event),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("EPUB opening position", () => {
  it("corrects the 262 to 30 jump once, even after Zotero's local write", async () => {
    const f = fixture();
    f.pos.native = early;
    f.pos.synced = false;
    f.render();
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.reader.navigate).toHaveBeenCalledExactlyOnceWith(
      locationFor(saved),
    );
    await f.dispose();
    expect(f.write).toHaveBeenCalledWith(
      "/tmp/sense-lingo-progress.json",
      JSON.stringify({ "1:BOOK": { latest: saved } }),
      expect.objectContaining({ flush: true }),
    );
  });

  it("catches late layout shifts and ignores small differences", async () => {
    const f = fixture();
    f.pos.top = near;
    await vi.advanceTimersByTimeAsync(900);
    expect(f.reader.navigate).not.toHaveBeenCalled();
    f.pos.top = early;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.reader.navigate).toHaveBeenCalledExactlyOnceWith(
      locationFor(saved),
    );
    await f.dispose();
  });

  it.each(["wheel", "keydown", "pointerdown", "touchstart"])(
    "respects %s and saves a deliberate backward move",
    async (name) => {
      const f = fixture();
      f.pos.top = saved;
      await vi.advanceTimersByTimeAsync(50);
      f.input.get(name)!({ isTrusted: true });
      f.pos.top = early;
      f.change();
      await vi.advanceTimersByTimeAsync(3000);
      expect(f.reader.navigate).not.toHaveBeenCalled();
      expect(f.write).toHaveBeenLastCalledWith(
        "/tmp/sense-lingo-progress.json",
        JSON.stringify({ "1:BOOK": { latest: early, previous: saved } }),
        expect.anything(),
      );
      f.menu();
      expect(f.commands).toHaveLength(1);
      f.commands[0].onCommand();
      expect(f.reader.navigate).toHaveBeenCalledWith(locationFor(saved));
      await f.dispose();
    },
  );

  it.each([
    "synced",
    "different",
    "explicit",
    "annotation",
    "later navigation",
    "existing",
    "disabled",
  ])("skips %s", async (reason) => {
    const f = fixture({
      existing: reason === "existing",
      disabled: reason === "disabled",
    });
    if (reason === "synced") f.pos.native = early;
    if (reason === "different") f.pos.native = near;
    if (reason === "explicit") f.view._options.location = { pageNumber: "30" };
    if (reason === "annotation")
      f.reader._internalReader._state.selectedAnnotationIDs.push("a");
    await vi.advanceTimersByTimeAsync(50);
    if (reason === "later navigation") f.view._lastNavigationTime++;
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.reader.navigate).not.toHaveBeenCalled();
    if (reason === "disabled") expect(f.write).not.toHaveBeenCalled();
    await f.dispose();
  });

  it("offers an older local backup manually without overriding the new synced target", async () => {
    const f = fixture({
      file: JSON.stringify({ "1:BOOK": { latest: early } }),
    });
    f.pos.top = saved;
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.reader.navigate).not.toHaveBeenCalled();
    f.menu();
    f.commands[0].onCommand();
    expect(f.reader.navigate).toHaveBeenCalledWith(locationFor(early));
    await f.dispose();
  });

  it("flushes a final move on shutdown before the pageChange notification", async () => {
    const f = fixture();
    f.pos.top = saved;
    await vi.advanceTimersByTimeAsync(50);
    f.input.get("wheel")!({ isTrusted: true });
    f.pos.top = near;
    await f.dispose();
    expect(f.write).toHaveBeenLastCalledWith(
      "/tmp/sense-lingo-progress.json",
      JSON.stringify({ "1:BOOK": { latest: near, previous: saved } }),
      expect.anything(),
    );
  });

  it("cancels pending checks and removes listeners on shutdown", async () => {
    const f = fixture();
    await vi.advanceTimersByTimeAsync(100);
    await f.dispose();
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.reader.navigate).not.toHaveBeenCalled();
    expect(f.input.size).toBe(0);
    expect(f.listeners.size).toBe(0);
  });
});
