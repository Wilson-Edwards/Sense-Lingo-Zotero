import { afterEach, describe, expect, it, vi } from "vitest";
import { flushLogs, log, warn } from "../src/utils/logger";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("file logging", () => {
  it("writes enabled debug logs in order and rotates a full file", async () => {
    let size = 100 * 1024 * 1024;
    const writes: string[] = [];
    const move = vi.fn(async () => {
      size = 0;
    });
    vi.stubGlobal("Zotero", {
      DataDirectory: { dir: "/data" },
      Prefs: { get: () => true },
      debug: vi.fn(),
    });
    vi.stubGlobal("PathUtils", {
      join: (...parts: string[]) => parts.join("/"),
    });
    vi.stubGlobal("IOUtils", {
      exists: async () => true,
      stat: async () => ({ size }),
      move,
      writeUTF8: async (_path: string, line: string) => writes.push(line),
    });

    log("first");
    warn("second");
    await flushLogs();

    expect(move).toHaveBeenCalledWith(
      "/data/sense-lingo.log",
      "/data/sense-lingo.log.1",
    );
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain("[sense-lingo] first");
    expect(writes[1]).toContain("[sense-lingo] WARN second");
  });

  it("keeps warnings when debug is disabled and recovers from write errors", async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk error"))
      .mockResolvedValue(1);
    vi.stubGlobal("Zotero", {
      DataDirectory: { dir: "/data" },
      Prefs: { get: () => false },
      debug: vi.fn(),
    });
    vi.stubGlobal("PathUtils", {
      join: (...parts: string[]) => parts.join("/"),
    });
    vi.stubGlobal("IOUtils", { exists: async () => false, writeUTF8: write });

    log("hidden");
    warn("first warning");
    warn("second warning");
    await flushLogs();

    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][1]).toContain("second warning");
  });
});
