/**
 * Zeno Watch error reporter (v1.0.1) — the single reporting pipeline
 * for every error in the app: native crashes, JS fatals, unhandled
 * promise rejections (routed through ErrorUtils by React Native),
 * React render errors (ErrorBoundary), player errors (ExoPlayer/VLC
 * with engine + code + MIME + position), and every feature failure
 * (playlist fetch/parse, profiles, favourites, settings, updates,
 * storage, search, navigation).
 *
 * Pipeline (three privacy gates, all mandatory):
 *   1. SCRUB BEFORE SAVE — every message / stack / context value is
 *      scrubbed with {@link scrubText} (TS twin of the Kotlin
 *      ReportScrubber) and verified clean before it is queued. A
 *      report that cannot be cleaned is DROPPED, never saved.
 *   2. DURABLE QUEUE — the scrubbed payload is written SYNCHRONOUSLY
 *      to the native file queue (<filesDir>/zenowatch-reports/pending/,
 *      one JSON file per report) in the same instant the error happens.
 *      A crash or force-stop immediately afterwards cannot lose it:
 *      the file is already on disk. filesDir (not cacheDir) is never
 *      reclaimed by the OS under storage pressure. The native side
 *      re-verifies cleanliness before writing (second gate). Where
 *      the native module is unavailable (non-Android), an AsyncStorage
 *      list is the fallback — best effort only, and documented as such.
 *   3. SCRUB BEFORE SEND — the flush path re-verifies every queued
 *      payload and drops (never sends) anything that is not clean.
 *
 * Sending: POST to the shared Zeno crash-reporter worker, no key,
 * worker schema (type ≤32, message ≤2000, stacktrace ≤32768,
 * app_version, version_code, device_model, device_brand,
 * android_version, sdk_int, context JSON ≤4096). There is NO `app`
 * field in the schema — the app is identified by `context.app =
 * "zeno-watch"` and by the `zenowatch-` prefix on `type`, so
 * `GET /reports?type=zenowatch-...` filters per area.
 *
 * Every report carries: `ts` (error time), `session_id` (one per app
 * launch, generated natively and shared with the Kotlin crash path),
 * `area`/`action` (the feature tag), error code + message, and player
 * info where it applies.
 *
 * Automatic, ON by default, no UI: install with
 * {@link installGlobalErrorCatcher} from client/index.js before
 * anything else, and call {@link flushErrorReports} at startup (the
 * installer does it) and when the app returns to the foreground.
 * Reporting never throws and never blocks the app: every public
 * function is wrapped so a reporter failure is silently swallowed.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Application from "expo-application";
import * as Device from "expo-device";
import { Platform } from "react-native";

import {
  queueReportSync,
  getNativeSessionId,
  getPendingReports,
  deletePendingReport,
} from "../../modules/crash-handler/src";

export type ReportArea =
  | "app"
  | "crash"
  | "playlist"
  | "favorites"
  | "settings"
  | "storage"
  | "update"
  | "search"
  | "player"
  | "network"
  | "ui";

const ENDPOINT = "https://zeno-crash-reporter.streammaster.workers.dev/report";

const FALLBACK_QUEUE_KEY = "zenowatch_error_reports";
const MAX_QUEUE = 100;
const MAX_MESSAGE_LEN = 2000;
const MAX_STACK_LEN = 32768;
const MAX_CONTEXT_JSON_LEN = 4096;
const SEND_TIMEOUT_MS = 10_000;
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];

// ── Scrubber (TS twin of Kotlin ReportScrubber — keep in sync) ─────────────
// Hermes-safe: no lookbehind anywhere (only lookahead, which Hermes
// has always supported). The bare-domain pattern uses a prefix capture
// instead of a lookbehind.

const REDACTED = "[redacted]";

const ALLOWLIST_HOSTS = [
  "com.zenowatch.app",
  "zeno-crash-reporter.streammaster.workers.dev",
  "api.github.com",
  "example.com",
];

const TLD =
  "(?:com|net|org|dev|tv|io|me|app|xyz|live|stream|online|site|club|top|info|biz|pro|cc|co|fr|de|uk|us|ru|eu|nl|ca|au|in|br)";

const URL_RE =
  /\b(?:https?|rtsp|rtsps|rtmp|rtmps|mms|mmsh|ftp|sftp|file|content|smb|nfs|webdav|dav):\/\/[^\s"'<>]+/gi;
const M3U_TOKEN_RE = /\b\S+\.m3u8?\b/gi;
const MAC_RE = /\b(?:[0-9A-F]{2}[:-]){5}[0-9A-F]{2}\b/gi;
const MAC_FLAT_RE = /\b[0-9A-F]{12}\b/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_RE =
  /\b(?:(?:[0-9A-F]{1,4}:){7}[0-9A-F]{1,4}|[0-9A-F]{1,4}(?::[0-9A-F]{1,4})*::(?:[0-9A-F]{1,4}:)*[0-9A-F]{1,4})\b/gi;
const FILE_PATH_RE =
  /(?:\/storage\/[^\s"'<>]*|\/sdcard\/[^\s"'<>]*|\/data\/[^\s"'<>]*|\/emulated\/[^\s"'<>]*|[A-Za-z]:\\[^\s"'<>]*)/gi;
const CREDENTIAL_PARAM_RE =
  /\b(username|password|user|pass|passwd|token|api[_-]?key|access[_-]?key|api[_-]?token|access[_-]?token|refresh[_-]?token|auth|session|sid|pin|secret|bearer|device[_-]?id|mac)=[^&\s"'<>]*/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// Prefix capture (^ or one non-word, non-dot char) instead of a
// lookbehind; the "(?!\\.[A-Za-z])" guard keeps Java/Kotlin package
// prefixes readable ("com.zenowatch.app.ui.…", "java.net.URL").
const BARE_DOMAIN_RE = new RegExp(
  `(^|[^\\w.])([A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.${TLD}\\b(?!\\.[A-Za-z])(?::\\d+)?(?:\\/[^\\s"'<>]*)?)`,
  "gi",
);
const XTREAM_PATH_RE = /\/(live|movie|series|timeshift)\/[^\s"'<>]+/gi;

const SCRUB_PATTERNS: RegExp[] = [
  URL_RE,
  M3U_TOKEN_RE,
  MAC_RE,
  MAC_FLAT_RE,
  IPV4_RE,
  IPV6_RE,
  FILE_PATH_RE,
  CREDENTIAL_PARAM_RE,
  EMAIL_RE,
  XTREAM_PATH_RE,
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function protectAllowlisted(text: string): {
  text: string;
  placeholders: string[];
} {
  let out = text;
  const placeholders: string[] = [];
  for (const host of ALLOWLIST_HOSTS) {
    // Whole-host match only (not preceded/followed by a word
    // character or a dot): "example.com" stays protected alone but
    // must NOT shield a longer user host like "playlist.example.com".
    const wholeHost = new RegExp(
      `(^|[^\\w.])(${escapeRegExp(host)})(?![\\w.])`,
      "gi",
    );
    if (wholeHost.test(out)) {
      const placeholder = "\uE000" + placeholders.length + "\uE000";
      placeholders.push(host);
      out = out.replace(wholeHost, `$1${placeholder}`);
    }
  }
  return { text: out, placeholders };
}

function restoreAllowlisted(text: string, placeholders: string[]): string {
  let out = text;
  placeholders.forEach((host, index) => {
    out = out.split("\uE000" + index + "\uE000").join(host);
  });
  return out;
}

/** Redact every user-data pattern in [text]. Never throws. */
export function scrubText(text: string): string {
  if (!text) return text;
  try {
    const { text: protectedText, placeholders } = protectAllowlisted(text);
    let out = protectedText;
    for (const pattern of SCRUB_PATTERNS) {
      pattern.lastIndex = 0;
      out = out.replace(pattern, REDACTED);
    }
    // Bare domains last (after e-mail + Xtream paths, same order as Kotlin).
    BARE_DOMAIN_RE.lastIndex = 0;
    out = out.replace(BARE_DOMAIN_RE, `$1${REDACTED}`);
    return restoreAllowlisted(out, placeholders);
  } catch {
    return REDACTED;
  }
}

/** True if the raw text contains ANY user-data pattern. */
export function containsUserData(text: string): boolean {
  if (!text) return false;
  const { text: unprotected } = protectAllowlisted(text);
  for (const pattern of SCRUB_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(unprotected)) return true;
  }
  BARE_DOMAIN_RE.lastIndex = 0;
  return BARE_DOMAIN_RE.test(unprotected);
}

/** True if the text is free of every user-data pattern. */
export function isCleanText(text: string): boolean {
  return !containsUserData(text);
}

/**
 * Scrub [text] and verify the result. Returns the scrubbed text, or
 * null when user data is still present after scrubbing — the caller
 * must DROP the report.
 */
export function scrubAndVerifyText(text: string): string | null {
  const scrubbed = scrubText(text);
  return isCleanText(scrubbed) ? scrubbed : null;
}

// ── Source shape (never the URL itself) ──────────────────────────────────────

/**
 * Describe a stream/playlist URL by shape only: "<scheme>/<kind>",
 * e.g. "https/hls", "rtsp/unknown", "file/mp4". The host, path,
 * query and credentials are never included — only the scheme and the
 * extension-derived kind.
 */
export function describeSourceShape(url: string): string {
  let scheme = "unknown";
  try {
    const parsed = new URL(url);
    scheme = parsed.protocol.replace(/:$/, "") || "unknown";
  } catch {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      scheme = url.split("://")[0].toLowerCase();
    }
  }
  const path = url.split("?")[0].toLowerCase();
  let kind = "unknown";
  if (path.endsWith(".m3u8") || path.endsWith(".m3u")) kind = "hls";
  else if (path.endsWith(".mpd")) kind = "dash";
  else if (path.endsWith(".ts")) kind = "ts";
  else if (path.endsWith(".mp4") || path.endsWith(".m4s")) kind = "mp4";
  else if (path.endsWith(".mkv")) kind = "mkv";
  else if (path.endsWith(".webm")) kind = "webm";
  else if (path.endsWith(".mp3")) kind = "mp3";
  else if (path.endsWith(".aac")) kind = "aac";
  else if (path.endsWith(".flv") || path.endsWith(".f4v")) kind = "flv";
  else if (path.endsWith(".avi")) kind = "avi";
  else if (path.endsWith(".mov")) kind = "mov";
  else if (path.includes(".ism/manifest") || path.endsWith(".ismc"))
    kind = "smooth";
  else if (path.includes("m3u8")) kind = "hls";
  return `${scheme}/${kind}`;
}

// ── Session + device info ────────────────────────────────────────────────────

let cachedSessionId: string | null = null;

/**
 * Session id for this app launch. Prefers the native per-process id
 * (shared with the Kotlin crash path, so native + JS reports from one
 * launch carry the same id); falls back to a JS-generated id where
 * the native module is unavailable.
 */
export function getSessionId(): string {
  if (cachedSessionId) return cachedSessionId;
  cachedSessionId =
    getNativeSessionId() ??
    `js-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`;
  return cachedSessionId;
}

interface DeviceInfo {
  appVersion: string;
  versionCode: number | null;
  deviceModel: string;
  deviceBrand: string;
  androidVersion: string;
  sdkInt: number | null;
}

let cachedDeviceInfo: DeviceInfo | null = null;

function getDeviceInfo(): DeviceInfo {
  if (cachedDeviceInfo) return cachedDeviceInfo;
  const fallback: DeviceInfo = {
    appVersion: "unknown",
    versionCode: null,
    deviceModel: "unknown",
    deviceBrand: "unknown",
    androidVersion: "unknown",
    sdkInt: null,
  };
  try {
    const versionCodeRaw = Application.nativeBuildVersion;
    const versionCode = versionCodeRaw
      ? Number.parseInt(versionCodeRaw, 10)
      : NaN;
    const platformVersion = Platform.Version;
    const info: DeviceInfo = {
      // NOTE: Device.deviceName is deliberately NOT used — it is the
      // user-set device name ("Kotch's phone") and therefore user data.
      appVersion: Application.nativeApplicationVersion ?? "unknown",
      versionCode: Number.isFinite(versionCode) ? versionCode : null,
      deviceModel: Device.modelName ?? "unknown",
      deviceBrand: Device.brand ?? "unknown",
      androidVersion:
        typeof platformVersion === "number"
          ? String(platformVersion)
          : (platformVersion ?? "unknown"),
      sdkInt: typeof platformVersion === "number" ? platformVersion : null,
    };
    cachedDeviceInfo = info;
    return info;
  } catch {
    cachedDeviceInfo = fallback;
    return fallback;
  }
}

// ── Report building (scrub before save) ─────────────────────────────────────

class DirtyReportError extends Error {}

function scrubContextValue(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    const clean = scrubAndVerifyText(value);
    if (clean === null) throw new DirtyReportError();
    return clean;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const scrubbed = scrubContextValue(item);
      if (scrubbed !== undefined) out.push(scrubbed);
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleanKey = scrubAndVerifyText(k);
      if (cleanKey === null) throw new DirtyReportError();
      const scrubbed = scrubContextValue(v);
      if (scrubbed !== undefined) out[cleanKey] = scrubbed;
    }
    return out;
  }
  const clean = scrubAndVerifyText(String(value));
  if (clean === null) throw new DirtyReportError();
  return clean;
}

/**
 * Build a worker-schema payload JSON. Returns null when any field
 * cannot be cleaned — the caller must drop the report, never send it.
 */
function buildPayload(
  type: string,
  message: string,
  stacktrace: string | undefined,
  context: Record<string, unknown>,
): string | null {
  try {
    const cleanMessage = scrubAndVerifyText(message.slice(0, MAX_MESSAGE_LEN));
    if (cleanMessage === null || cleanMessage.length === 0) return null;
    const cleanStack =
      stacktrace && stacktrace.length > 0
        ? scrubAndVerifyText(stacktrace.slice(0, MAX_STACK_LEN))
        : "";
    if (cleanStack === null) return null;

    const fullContext = scrubContextValue({
      app: "zeno-watch",
      session_id: getSessionId(),
      ts: Date.now(),
      ...context,
    }) as Record<string, unknown>;

    let contextJson = JSON.stringify(fullContext);
    if (contextJson.length > MAX_CONTEXT_JSON_LEN) {
      // Drop the bulky optional keys first, then give up.
      delete fullContext.switches;
      delete fullContext.lastSwitch;
      contextJson = JSON.stringify(fullContext);
      if (contextJson.length > MAX_CONTEXT_JSON_LEN) return null;
    }

    const info = getDeviceInfo();
    const payload = {
      type: type.slice(0, 32),
      message: cleanMessage,
      stacktrace: cleanStack ?? "",
      app_version: info.appVersion.slice(0, 32),
      version_code: info.versionCode,
      device_model: info.deviceModel.slice(0, 64),
      device_brand: info.deviceBrand.slice(0, 64),
      android_version: info.androidVersion.slice(0, 32),
      sdk_int: info.sdkInt,
      context: fullContext,
    };
    return JSON.stringify(payload);
  } catch (err) {
    if (err instanceof DirtyReportError) return null;
    return null;
  }
}

// ── Dedupe (same error via ErrorUtils + ErrorBoundary, etc.) ────────────────

const recentReports = new Map<string, number>();

function isDuplicate(key: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentReports) {
    if (now - ts > DEDUPE_WINDOW_MS) recentReports.delete(k);
  }
  if (recentReports.has(key)) return true;
  recentReports.set(key, now);
  return false;
}

// ── Durable queue ────────────────────────────────────────────────────────────

function enqueuePayload(payloadJson: string): void {
  try {
    // Synchronous file queue on Android — the report is on disk in
    // the same instant the error happens (see ReportQueue.kt).
    if (queueReportSync(payloadJson)) return;
  } catch {
    // fall through to the AsyncStorage fallback
  }
  // Fallback (non-Android / native queue unavailable): AsyncStorage
  // list. Best effort only — it is async, so a crash in the same
  // instant could still lose a report written here. On Android the
  // file queue above is the path that survives a crash.
  void enqueueFallback(payloadJson);
}

async function enqueueFallback(payloadJson: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(FALLBACK_QUEUE_KEY);
    const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    if (!Array.isArray(list)) return;
    list.push(payloadJson);
    while (list.length > MAX_QUEUE) list.shift();
    await AsyncStorage.setItem(FALLBACK_QUEUE_KEY, JSON.stringify(list));
  } catch {
    // Queue failure must never break the app.
  }
}

// ── Sending (scrub before send) ─────────────────────────────────────────────

let flushInFlight = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayIndex = 0;

async function postReport(payloadJson: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payloadJson,
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Re-verify a queued payload before sending; false = drop it. */
function isPayloadClean(payloadJson: string): boolean {
  try {
    const parsed = JSON.parse(payloadJson) as {
      message?: unknown;
      stacktrace?: unknown;
      context?: unknown;
    };
    if (typeof parsed.message === "string" && !isCleanText(parsed.message)) {
      return false;
    }
    if (
      typeof parsed.stacktrace === "string" &&
      parsed.stacktrace.length > 0 &&
      !isCleanText(parsed.stacktrace)
    ) {
      return false;
    }
    if (parsed.context !== undefined) {
      if (!isCleanText(JSON.stringify(parsed.context))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function flushOnce(): Promise<boolean> {
  // Native file queue first (the durable one).
  const pending = await getPendingReports();
  for (const item of pending) {
    if (!isPayloadClean(item.content)) {
      // Dirty after all — drop it, never send user data.
      await deletePendingReport(item.id);
      continue;
    }
    const ok = await postReport(item.content);
    if (!ok) return false;
    await deletePendingReport(item.id);
  }

  // AsyncStorage fallback queue (non-Android only in practice).
  let fallbackList: string[] = [];
  try {
    const raw = await AsyncStorage.getItem(FALLBACK_QUEUE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) fallbackList = parsed as string[];
  } catch {
    fallbackList = [];
  }
  const sentPayloads = new Set<string>();
  for (const payloadJson of fallbackList) {
    if (!isPayloadClean(payloadJson)) {
      sentPayloads.add(payloadJson); // drop dirty payloads
      continue;
    }
    const ok = await postReport(payloadJson);
    if (!ok) break;
    sentPayloads.add(payloadJson);
  }
  if (sentPayloads.size > 0) {
    try {
      // Re-read: reports queued while we were sending must survive.
      const raw = await AsyncStorage.getItem(FALLBACK_QUEUE_KEY);
      const current: unknown = raw ? JSON.parse(raw) : [];
      const remaining = Array.isArray(current)
        ? (current as string[]).filter((p) => !sentPayloads.has(p))
        : [];
      await AsyncStorage.setItem(FALLBACK_QUEUE_KEY, JSON.stringify(remaining));
    } catch {
      // Best effort.
    }
  }
  return true;
}

function scheduleRetry(): void {
  if (retryTimer !== null) return;
  const delay =
    RETRY_DELAYS_MS[Math.min(retryDelayIndex, RETRY_DELAYS_MS.length - 1)];
  retryDelayIndex += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushErrorReports();
  }, delay);
  // In Node (tests) don't keep the process alive for a pending retry;
  // in React Native setTimeout returns a number and this is a no-op.
  (retryTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * Send every queued report, oldest first, deleting each one only
 * after the server accepts it. Stops at the first failure and
 * retries with backoff (5s → 30s → 2m → 10m). Never throws.
 */
export async function flushErrorReports(): Promise<void> {
  if (flushInFlight) return;
  flushInFlight = true;
  try {
    const allSent = await flushOnce();
    if (allSent) {
      retryDelayIndex = 0;
    } else {
      scheduleRetry();
    }
  } catch {
    scheduleRetry();
  } finally {
    flushInFlight = false;
  }
}

// ── Error shaping ────────────────────────────────────────────────────────────

function errorDetails(error: unknown): {
  name: string;
  message: string;
  stack?: string;
} {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      message: error.message || String(error),
      stack: error.stack,
    };
  }
  if (typeof error === "string") {
    return { name: "Error", message: error };
  }
  try {
    return { name: "Error", message: JSON.stringify(error) ?? String(error) };
  } catch {
    return { name: "Error", message: String(error) };
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * General feature-error reporter — call it from every feature when it
 * fails: `reportFeatureError("playlist", "fetch", err, { source })`.
 * `type` becomes `zenowatch-<area>-<action>` (≤32 chars) and
 * `context` carries `area`/`action` plus the caller's extras.
 * The error message and every context value are scrubbed before the
 * report is queued; a report that cannot be cleaned is dropped.
 * Never throws.
 */
export function reportFeatureError(
  area: ReportArea,
  action: string,
  error: unknown,
  context: Record<string, unknown> = {},
): void {
  try {
    const { name, message, stack } = errorDetails(error);
    const type = `zenowatch-${area}-${action}`.slice(0, 32);
    const fullMessage = `[ZenoWatch] ${area}/${action}: ${name}: ${message}`;
    const dedupeKey = `${type}|${fullMessage.slice(0, 200)}`;
    if (isDuplicate(dedupeKey)) return;
    const payload = buildPayload(type, fullMessage, stack, {
      area,
      action,
      ...context,
    });
    if (!payload) return;
    enqueuePayload(payload);
    void flushErrorReports();
  } catch {
    // Reporting must never break the app.
  }
}

export type CrashSource = "native" | "js" | "react";

/**
 * Crash report (uncaught JVM crash consumed from the native handler,
 * fatal JS error, or React render error caught by ErrorBoundary).
 * `type` is `zenowatch-crash`; `context.source` says which layer.
 */
export function reportCrash(options: {
  message: string;
  stacktrace?: string;
  source: CrashSource;
}): void {
  try {
    const type = "zenowatch-crash";
    const fullMessage = `[ZenoWatch] ${options.source} crash: ${options.message}`;
    const dedupeKey = `${type}|${fullMessage.slice(0, 200)}`;
    if (isDuplicate(dedupeKey)) return;
    const payload = buildPayload(type, fullMessage, options.stacktrace, {
      area: "crash",
      action: options.source,
      source: options.source,
    });
    if (!payload) return;
    enqueuePayload(payload);
    void flushErrorReports();
  } catch {
    // Reporting must never break the app.
  }
}

export interface EngineSwitch {
  from: string;
  to: string;
  reason: string;
  ts?: number;
}

export interface PlayerErrorDetails {
  /** Active engine at error time ("exoplayer" | "vlc"). */
  engine: string;
  /** ExoPlayer errorCode (number) or VLC code string. */
  code?: string | number;
  /** ExoPlayer errorCodeName / VLC code name. */
  codeName?: string;
  /** MIME attempted/detected (extension-derived, never a URL). */
  mime?: string | null;
  /** "live" | "vod". */
  streamType?: string;
  /** Playback position / duration (ms) at error time. */
  positionMs?: number;
  durationMs?: number;
  isPlaying?: boolean;
  /** "<scheme>/<kind>" — shape only, never the URL. */
  sourceShape?: string;
  consecutiveErrors?: number;
  switches?: EngineSwitch[];
  /** Human display message (already stripped of any envelope). */
  displayMessage: string;
}

/**
 * Player error report — every playback failure (including the
 * "Source error" screen) with the active engine, error code + name,
 * MIME, stream type, position/duration, playing state and the
 * engine-switch history. `type` is `zenowatch-player-error`.
 */
export function reportPlayerError(details: PlayerErrorDetails): void {
  try {
    const type = "zenowatch-player-error";
    const fullMessage = `[ZenoWatch] player error [${details.engine}]: ${details.displayMessage}`;
    const dedupeKey = `${type}|${fullMessage.slice(0, 200)}`;
    if (isDuplicate(dedupeKey)) return;
    const switches = (details.switches ?? []).slice(-5);
    const lastSwitch =
      switches.length > 0
        ? `${switches[switches.length - 1].from}->${switches[switches.length - 1].to}:${switches[switches.length - 1].reason}`
        : undefined;
    const payload = buildPayload(type, fullMessage, undefined, {
      area: "player",
      action: "error",
      engine: details.engine,
      code: details.code !== undefined ? String(details.code) : undefined,
      codeName: details.codeName,
      mime: details.mime ?? undefined,
      streamType: details.streamType,
      positionMs: details.positionMs,
      durationMs: details.durationMs,
      isPlaying: details.isPlaying,
      sourceShape: details.sourceShape,
      consecutiveErrors: details.consecutiveErrors,
      switchesCount: switches.length,
      switches: switches.length > 0 ? switches : undefined,
      lastSwitch,
    });
    if (!payload) return;
    enqueuePayload(payload);
    void flushErrorReports();
  } catch {
    // Reporting must never break the app.
  }
}

// ── Native player-error envelope (see PlayerErrorEnvelope.kt) ────────────────

/**
 * Parse a native onError message. The native layer wraps structured
 * details in a JSON envelope {"v":1,"display":"…",…}; plain messages
 * return null (caller uses the raw string as the display message).
 */
export function parsePlayerErrorMessage(raw: string): {
  display: string;
  details: Record<string, unknown>;
} | null {
  try {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return null;
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && parsed.v === 1 && typeof parsed.display === "string") {
      return { display: parsed.display, details: parsed };
    }
    return null;
  } catch {
    return null;
  }
}

// ── Global catcher (install once, at the entry point) ────────────────────────

let globalCatcherInstalled = false;

/**
 * Install the global error catcher — call once from client/index.js
 * BEFORE anything else runs, so it covers the whole app lifetime,
 * from launch until the app is closed:
 *   - JS errors + unhandled promise rejections (React Native routes
 *     both through ErrorUtils' global handler),
 *   - fatal JS errors → crash report (source "js"),
 *   - non-fatal JS errors → feature report (app/uncaught-js).
 * Native crashes are caught by the Kotlin handler (installed at
 * Application OnCreate, before the JS bundle loads) and reach this
 * pipeline via getPendingCrashes() in LogCapture; render errors are
 * caught by the ErrorBoundary in App.tsx. The previous global
 * handler (if any) is still called, and LogCapture chains on top of
 * this one — no handler is lost. Idempotent; never throws.
 */
export function installGlobalErrorCatcher(): void {
  if (globalCatcherInstalled) return;
  globalCatcherInstalled = true;
  try {
    const ErrorUtils = (global as unknown as Record<string, unknown>)
      .ErrorUtils as
      | {
          setGlobalHandler?: (
            h: (e: unknown, isFatal?: boolean) => void,
          ) => void;
          getGlobalHandler?: () =>
            | ((e: unknown, isFatal?: boolean) => void)
            | undefined;
        }
      | undefined;
    if (!ErrorUtils?.setGlobalHandler) return;
    const prev = ErrorUtils.getGlobalHandler?.();
    ErrorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
      try {
        if (isFatal) {
          const { name, message, stack } = errorDetails(error);
          reportCrash({
            message: `${name}: ${message}`,
            stacktrace: stack,
            source: "js",
          });
        } else {
          reportFeatureError("app", "uncaught-js", error);
        }
      } catch {
        // Reporting must never break the error path.
      }
      if (typeof prev === "function") {
        try {
          prev(error, isFatal);
        } catch {
          // ignore
        }
      }
    });
  } catch {
    // Never break startup.
  }
  // Flush anything queued by a previous session as soon as we are up.
  void flushErrorReports();
}
