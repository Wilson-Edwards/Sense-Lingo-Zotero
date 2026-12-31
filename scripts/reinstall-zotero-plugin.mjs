#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
);
const addonId = packageJson.config.addonID;
const addonRef = packageJson.config.addonRef;
const xpiPath = path.join(ROOT, ".scaffold", "build", `${addonRef}.xpi`);
const buildAddonDir = path.join(ROOT, ".scaffold", "build", "addon");
const backupRoot = path.join(ROOT, ".scaffold", "reinstall-backup");
const defaultBinary = "/Applications/Zotero.app/Contents/MacOS/zotero";

const options = parseArgs(process.argv.slice(2));

if (options.help) {
  printHelp();
  process.exit(0);
}

loadDotEnv(path.join(ROOT, ".env"));

const binaryPath =
  options.binary || process.env.ZOTERO_PLUGIN_ZOTERO_BIN_PATH || defaultBinary;
const profilePath = resolveProfilePath(options.profile);

if (!fs.existsSync(binaryPath)) {
  fail(`找不到 Zotero 可执行文件：${binaryPath}`);
}
if (!fs.existsSync(profilePath)) {
  fail(`找不到 Zotero profile：${profilePath}`);
}

if (options.build) {
  log("构建最新插件...");
  runOrFail("npm", ["run", "build"], { cwd: ROOT });
}

const builtManifest = readJson(path.join(buildAddonDir, "manifest.json"));
if (builtManifest.applications?.zotero?.id !== addonId) {
  fail(`构建产物的插件 ID 不匹配：${builtManifest.applications?.zotero?.id}`);
}
if (!fs.existsSync(xpiPath)) {
  fail(`找不到构建产物：${xpiPath}`);
}

if (isZoteroRunning(binaryPath)) {
  log("正在退出 Zotero...");
  quitZotero(binaryPath);
}

const backupDir = createBackup(profilePath);
log(`已备份到：${backupDir}`);

uninstallFromProfile(profilePath);
installIntoProfile(profilePath, builtManifest);

log(`已安装 Sense Lingo ${builtManifest.version}`);

if (!options.launch) {
  log("已跳过启动 Zotero（--no-launch）。");
  process.exit(0);
}

const dataDir = resolveDataDir(profilePath);
const startedAt = Date.now();

log("正在启动 Zotero...");
launchZotero(binaryPath, profilePath);

const verified = await waitForPluginStartup({
  binaryPath,
  profilePath,
  dataDir,
  expectedVersion: builtManifest.version,
  startedAt,
});

if (!verified) {
  fail(
    [
      "Zotero 已启动，但未能在 30 秒内确认 Sense Lingo 完成加载。",
      `请查看 Zotero 的调试输出或 ${path.join(dataDir || "", "sense-lingo.log")}。`,
      `如需恢复，插件与注册信息备份在：${backupDir}`,
    ].join("\n"),
  );
}

log(`完成：Zotero 已使用 Sense Lingo ${builtManifest.version} 重新启动。`);

function parseArgs(args) {
  const parsed = {
    build: true,
    launch: true,
    help: false,
    binary: "",
    profile: "",
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--no-build") parsed.build = false;
    else if (arg === "--no-launch") parsed.launch = false;
    else if (arg === "--binary") parsed.binary = args[++index] || "";
    else if (arg === "--profile") parsed.profile = args[++index] || "";
    else fail(`未知参数：${arg}\n运行 --help 查看用法。`);
  }

  return parsed;
}

function printHelp() {
  console.log(`用法：npm run reinstall -- [选项]

构建并重装 Sense Lingo 到 Zotero 默认 profile，然后重启 Zotero。

选项：
  --profile <path>  指定 Zotero profile
  --binary <path>   指定 Zotero 可执行文件
  --no-build        复用现有 .scaffold/build/sense-lingo.xpi
  --no-launch       只替换文件，不启动 Zotero
  -h, --help        显示帮助`);
}

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;

  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || process.env[match[1]] !== undefined) continue;

    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

function resolveProfilePath(override) {
  if (override) return path.resolve(override);
  if (process.env.ZOTERO_PLUGIN_PROFILE_PATH) {
    return path.resolve(process.env.ZOTERO_PLUGIN_PROFILE_PATH);
  }

  const zoteroRoot = path.join(
    os.homedir(),
    "Library",
    "Application Support",
    "Zotero",
  );
  const profilesIni = path.join(zoteroRoot, "profiles.ini");

  if (fs.existsSync(profilesIni)) {
    const profiles = parseProfilesIni(fs.readFileSync(profilesIni, "utf8"));
    const selected = profiles.find((profile) => profile.default) ?? profiles[0];
    if (selected?.path) {
      return selected.relative
        ? path.resolve(zoteroRoot, selected.path)
        : path.resolve(selected.path);
    }
  }

  const profilesDir = path.join(zoteroRoot, "Profiles");
  const fallback = fs
    .readdirSync(profilesDir, { withFileTypes: true })
    .find((entry) => entry.isDirectory() && entry.name.endsWith(".default"));
  if (fallback) return path.join(profilesDir, fallback.name);

  fail("无法自动定位 Zotero profile，请通过 --profile 指定。");
}

function parseProfilesIni(content) {
  const profiles = [];
  let current = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^\[Profile\d+\]$/.test(line)) {
      current = {};
      profiles.push(current);
      continue;
    }
    if (!current || !line.includes("=")) continue;

    const separator = line.indexOf("=");
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (key === "Path") current.path = value;
    if (key === "IsRelative") current.relative = value === "1";
    if (key === "Default") current.default = value === "1";
  }

  return profiles;
}

function createBackup(profilePath) {
  const timestamp = new Date()
    .toISOString()
    .replaceAll(":", "-")
    .replace(/\.\d{3}Z$/, "Z");
  const directory = path.join(backupRoot, timestamp);
  fs.mkdirSync(directory, { recursive: true });

  const targets = [
    path.join(profilePath, "extensions.json"),
    path.join(profilePath, "addonStartup.json.lz4"),
    path.join(profilePath, "extensions", `${addonId}.xpi`),
    path.join(profilePath, "extensions", addonId),
  ];

  const backedUp = [];
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    const destination = path.join(directory, path.basename(target));
    fs.cpSync(target, destination, { recursive: true });
    backedUp.push(destination);
  }

  fs.writeFileSync(
    path.join(directory, "backup-info.json"),
    `${JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        profilePath,
        addonId,
        sourceXpi: xpiPath,
        backups: backedUp,
      },
      null,
      2,
    )}\n`,
  );

  return directory;
}

function uninstallFromProfile(profilePath) {
  const extensionsDir = path.join(profilePath, "extensions");
  const extensionTargets = [
    path.join(extensionsDir, `${addonId}.xpi`),
    path.join(extensionsDir, addonId),
  ];

  for (const target of extensionTargets) {
    if (fs.existsSync(target))
      fs.rmSync(target, { recursive: true, force: true });
  }

  const startupCache = path.join(profilePath, "addonStartup.json.lz4");
  if (fs.existsSync(startupCache)) fs.rmSync(startupCache, { force: true });

  const extensionsJsonPath = path.join(profilePath, "extensions.json");
  const extensionsJson = fs.existsSync(extensionsJsonPath)
    ? readJson(extensionsJsonPath)
    : { addons: [], schemaVersion: 33 };
  extensionsJson.addons = (extensionsJson.addons ?? []).filter(
    (addon) => addon.id !== addonId,
  );
  writeJsonAtomic(extensionsJsonPath, extensionsJson);
}

function installIntoProfile(profilePath, manifest) {
  const extensionsDir = path.join(profilePath, "extensions");
  fs.mkdirSync(extensionsDir, { recursive: true });

  const installedXpiPath = path.join(extensionsDir, `${addonId}.xpi`);
  const temporaryXpiPath = `${installedXpiPath}.installing`;
  fs.copyFileSync(xpiPath, temporaryXpiPath);
  fs.renameSync(temporaryXpiPath, installedXpiPath);

  const extensionsJsonPath = path.join(profilePath, "extensions.json");
  const extensionsJson = fs.existsSync(extensionsJsonPath)
    ? readJson(extensionsJsonPath)
    : { addons: [], schemaVersion: 33 };
  const addons = extensionsJson.addons ?? [];
  const previousIndex = addons.findIndex((addon) => addon.id === addonId);
  const previous = previousIndex >= 0 ? addons[previousIndex] : null;
  const entry = createAddonEntry(previous, installedXpiPath, manifest);

  extensionsJson.addons =
    previousIndex >= 0
      ? addons.map((addon, index) => (index === previousIndex ? entry : addon))
      : [...addons, entry];
  writeJsonAtomic(extensionsJsonPath, extensionsJson);
}

function createAddonEntry(previous, installedXpiPath, manifest) {
  const now = Date.now();
  const zoteroManifest = manifest.applications?.zotero ?? {};
  const entry = previous
    ? structuredClone(previous)
    : {
        id: addonId,
        syncGUID: `{${crypto.randomUUID()}}`,
        type: "extension",
        loader: null,
        installOrigins: null,
        manifestVersion: 2,
        optionsURL: null,
        optionsType: null,
        optionsBrowserStyle: true,
        aboutURL: null,
        visible: true,
        appDisabled: false,
        embedderDisabled: false,
        applyBackgroundUpdates: 1,
        skinnable: false,
        sourceURI: null,
        releaseNotesURI: null,
        softDisabled: false,
        foreignInstall: true,
        strictCompatibility: true,
        locales: [],
        targetPlatforms: [],
        signedState: 0,
        signedTypes: [],
        signedDate: null,
        dependencies: [],
        incognito: "spanning",
        userPermissions: { permissions: [], origins: [], data_collection: [] },
        optionalPermissions: {
          permissions: [],
          origins: [],
          data_collection: [],
        },
        requestedPermissions: {
          permissions: [],
          origins: [],
          data_collection: [],
        },
        iconURL: null,
        blocklistAttentionDismissed: false,
        blocklistState: 0,
        blocklistURL: null,
        hidden: false,
        recommendationState: null,
        location: "app-profile",
      };

  entry.id = addonId;
  entry.version = manifest.version;
  entry.active = true;
  entry.userDisabled = false;
  entry.appDisabled = false;
  entry.seen = true;
  entry.foreignInstall = true;
  entry.startupData = null;
  entry.installDate = previous?.installDate ?? now;
  entry.updateDate = now;
  entry.path = installedXpiPath;
  entry.rootURI = `jar:${pathToFileURL(installedXpiPath).href}!/`;
  entry.updateURL = zoteroManifest.update_url ?? previous?.updateURL ?? null;
  entry.targetApplications = [
    {
      id: "zotero@zotero.org",
      minVersion: zoteroManifest.strict_min_version ?? "7.0",
      maxVersion: zoteroManifest.strict_max_version ?? "*",
    },
  ];
  entry.defaultLocale = {
    name: manifest.name,
    description: manifest.description,
    creator: manifest.author ?? null,
    homepageURL: manifest.homepage_url ?? null,
    developers: null,
    translators: null,
    contributors: null,
  };
  entry.icons = manifest.icons ?? previous?.icons ?? null;
  entry.installTelemetryInfo = {
    source: "app-profile",
    method: "sideload",
  };

  return entry;
}

function resolveDataDir(profilePath) {
  const configured = process.env.ZOTERO_PLUGIN_DATA_DIR;
  if (configured) return path.resolve(configured);

  const prefsPath = path.join(profilePath, "prefs.js");
  if (!fs.existsSync(prefsPath)) return "";

  const match = /^user_pref\("extensions\.zotero\.dataDir",\s*"(.+)"\);/m.exec(
    fs.readFileSync(prefsPath, "utf8"),
  );
  return match ? match[1].replaceAll('\\"', '"').replaceAll("\\\\", "\\") : "";
}

function isZoteroRunning(binaryPath) {
  const result = spawnSync("pgrep", ["-f", binaryPath], {
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function quitZotero(binaryPath) {
  spawnSync(
    "/usr/bin/osascript",
    ["-e", 'tell application id "org.zotero.zotero" to quit'],
    { encoding: "utf8" },
  );
  if (!waitUntil(() => !isZoteroRunning(binaryPath), 10_000)) {
    fail("Zotero 未能正常退出。请确认没有未保存操作或退出确认框，然后重试。");
  }
}

function launchZotero(binaryPath, profilePath) {
  const appPath = getMacAppPath(binaryPath);
  const args = ["--profile", profilePath, "--purgecaches"];

  if (appPath) {
    const result = spawnSync(
      "/usr/bin/open",
      ["-na", appPath, "--args", ...args],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      fail(`启动 Zotero 失败：${result.stderr || result.stdout}`);
    }
    return;
  }

  const child = spawn(binaryPath, args, {
    detached: true,
    env: process.env,
    stdio: "ignore",
  });
  child.unref();
}

function getMacAppPath(binaryPath) {
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
  const markerIndex = binaryPath.lastIndexOf(marker);
  return markerIndex > 0 ? binaryPath.slice(0, markerIndex) : "";
}

async function waitForPluginStartup({
  binaryPath,
  profilePath,
  dataDir,
  expectedVersion,
  startedAt,
}) {
  const extensionsJsonPath = path.join(profilePath, "extensions.json");
  const logPath = dataDir ? path.join(dataDir, "sense-lingo.log") : "";
  const deadline = Date.now() + 30_000;
  let processSeen = false;

  while (Date.now() < deadline) {
    if (isZoteroRunning(binaryPath)) processSeen = true;

    if (logPath && startupLoggedSince(logPath, startedAt)) return true;

    try {
      const record = readJson(extensionsJsonPath).addons?.find(
        (addon) => addon.id === addonId,
      );
      if (
        processSeen &&
        record?.active === true &&
        !record.userDisabled &&
        record.version === expectedVersion &&
        Date.now() - startedAt > 4_000
      ) {
        return true;
      }
    } catch {
      // Zotero may be rewriting the file; retry until the deadline.
    }

    await sleep(250);
  }

  return false;
}

function startupLoggedSince(logPath, startedAt) {
  try {
    const stat = fs.statSync(logPath);
    if (stat.mtimeMs < startedAt - 1_000) return false;

    const length = Math.min(stat.size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    const descriptor = fs.openSync(logPath, "r");
    fs.readSync(descriptor, buffer, 0, length, Math.max(0, stat.size - length));
    fs.closeSync(descriptor);
    return buffer.toString("utf8").includes("[sense-lingo] startup finished");
  } catch {
    return false;
  }
}

function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    sleepSync(200);
  }
  return predicate();
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJsonAtomic(file, value) {
  const temporaryPath = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporaryPath, file);
}

function runOrFail(command, args, { cwd = process.cwd(), ...options } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: options.stdio ?? "inherit",
    detached: options.detached,
  });

  if (result.error) fail(result.error.message);
  if (typeof result.status === "number" && result.status !== 0) {
    fail(`${command} 执行失败，退出码 ${result.status}`);
  }
}

function log(message) {
  console.log(`[reinstall] ${message}`);
}

function fail(message) {
  console.error(`\n[reinstall] ${message}`);
  process.exit(1);
}
