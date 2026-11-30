import { requireOptionalNativeModule } from "expo-modules-core";

export interface PendingCrash {
  /** Filename, e.g. "zenowatch-crash-20240704-120155-12345.txt". */
  filename: string;
  /** Full UTF-8 contents written by the native handler. */
  content: string;
}

export interface QueuedReport {
  /** Filename inside <filesDir>/zenowatch-reports/pending/. */
  id: string;
  /** Worker-schema report JSON (already scrubbed when queued). */
  content: string;
}

interface CrashHandlerModuleType {
  /** JS-callable. Returns crash files written on a previous run, then consumes them. */
  getAndConsumePendingCrashes(): Promise<PendingCrash[]>;
  /**
   * Synchronously append a worker-schema report JSON to the durable
   * file queue (<filesDir>/zenowatch-reports/pending/). Returns true
   * when the file is on disk. Synchronous on purpose: a crash right
   * after the error cannot lose a report that is already a file.
   */
  queueReport(reportJson: string): boolean;
  /** Session id for this app launch (one per process, shared native+JS). */
  getSessionId(): string;
  /** All pending queued reports, oldest first. */
  getPendingReports(): Promise<QueuedReport[]>;
  /** Delete one pending report after the server accepted it. */
  deletePendingReport(id: string): Promise<boolean>;
}

const CrashHandlerModule =
  requireOptionalNativeModule<CrashHandlerModuleType>("CrashHandler");

/**
 * Returns crash trace files written by the native Kotlin handler on a
 * previous run, then moves them aside so they don't reappear next launch.
 * Returns [] if the native module isn't available (e.g. on non-Android).
 */
export async function getPendingCrashes(): Promise<PendingCrash[]> {
  if (!CrashHandlerModule) return [];
  try {
    return await CrashHandlerModule.getAndConsumePendingCrashes();
  } catch {
    return [];
  }
}

/** True when the native durable file queue is available (Android). */
export function isReportQueueAvailable(): boolean {
  return !!CrashHandlerModule;
}

/**
 * Synchronously queue a report payload for later sending. The payload
 * must already be scrubbed by the caller (the native side re-verifies
 * and refuses dirty payloads). Returns false when the native queue is
 * unavailable or the payload was refused — the caller falls back to
 * AsyncStorage in that case.
 */
export function queueReportSync(reportJson: string): boolean {
  if (!CrashHandlerModule) return false;
  try {
    return CrashHandlerModule.queueReport(reportJson) === true;
  } catch {
    return false;
  }
}

/**
 * Session id for this app launch, shared by the native crash path and
 * the JS reporter so every report from one launch carries the same id.
 * Returns null when the native module isn't available.
 */
export function getNativeSessionId(): string | null {
  if (!CrashHandlerModule) return null;
  try {
    const id = CrashHandlerModule.getSessionId();
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** All pending queued reports, oldest first. [] when unavailable. */
export async function getPendingReports(): Promise<QueuedReport[]> {
  if (!CrashHandlerModule) return [];
  try {
    return await CrashHandlerModule.getPendingReports();
  } catch {
    return [];
  }
}

/** Delete one pending report after the server accepted it. */
export async function deletePendingReport(id: string): Promise<boolean> {
  if (!CrashHandlerModule) return false;
  try {
    return await CrashHandlerModule.deletePendingReport(id);
  } catch {
    return false;
  }
}
