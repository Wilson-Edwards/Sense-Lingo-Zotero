import { config } from "../../package.json";
import { getBooleanPref } from "./prefs";

const PREFIX = `[${config.addonRef}]`;
const MAX_LOG_BYTES = 100 * 1024 * 1024;
let fileQueue: Promise<void> = Promise.resolve();

/** Wait for queued writes when the plugin is unloaded. */
export async function flushLogs(): Promise<void> {
  await fileQueue;
}

async function appendFile(line: string): Promise<void> {
  const directory = Zotero.DataDirectory?.dir;
  if (
    !directory ||
    typeof IOUtils === "undefined" ||
    typeof PathUtils === "undefined"
  ) {
    return;
  }
  const path = PathUtils.join(directory, "sense-lingo.log");
  if (await IOUtils.exists(path)) {
    const { size = 0 } = await IOUtils.stat(path);
    if (size >= MAX_LOG_BYTES) {
      await IOUtils.move(path, `${path}.1`);
    }
  }
  await IOUtils.writeUTF8(path, `${new Date().toISOString()} ${line}\n`, {
    mode: "appendOrCreate",
  });
}

function stringify(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Logging must never take the request down: the client logs while running in
 * unit tests too, where neither the `debug` pref nor `Zotero.debug` exists.
 */
function debugEnabled(): boolean {
  try {
    return getBooleanPref("debug", true);
  } catch {
    return false;
  }
}

function emit(line: string): void {
  try {
    Zotero.debug(line);
  } catch {
    // Unit tests run outside Zotero; there is no debug output to write to.
  }
  // Serialize appends and rotation. Never let a filesystem error break a job.
  fileQueue = fileQueue.then(() => appendFile(line)).catch(() => undefined);
}

/** Verbose log, only when the `debug` pref is on. */
export function log(...args: unknown[]): void {
  if (!debugEnabled()) {
    return;
  }
  emit(`${PREFIX} ${args.map(stringify).join(" ")}`);
}

export function warn(...args: unknown[]): void {
  emit(`${PREFIX} WARN ${args.map(stringify).join(" ")}`);
}

export function error(...args: unknown[]): void {
  emit(`${PREFIX} ERROR ${args.map(stringify).join(" ")}`);
}
