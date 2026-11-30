package expo.modules.crashhandler

import android.os.Build
import android.os.Process
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Captures native (JVM) uncaught-exception stack traces to a file before
 * the process dies, so the in-app log viewer can surface them on the
 * next launch.
 *
 * Files land at: <cacheDir>/zenowatch-crashes/zenowatch-crash-<ts>-<pid>.txt
 *
 * JS side (modules/crash-handler/src/index.ts → getPendingCrashes()) calls
 * getAndConsumePendingCrashes() at launch to read and remove them, then
 * pushes them into the in-memory log ring buffer (client/lib/logStore.ts).
 *
 * The previous handler (if any) is still invoked after we've flushed the
 * trace so system-level crash dialogs / ANR workflows keep working.
 *
 * Install timing: Expo modules' OnCreate hook runs during Application
 * registration (before the React Native bundle loads), so the handler is
 * in place before any JS-initiated native code runs — catching even
 * early-boot native crashes that take the app down at the splash screen.
 */
class CrashHandlerModule : Module() {
  companion object {
    private const val TAG = "ZenoWatchCrashHandler"
    private const val DIR_NAME = "zenowatch-crashes"
    private const val CONSUMED_NAME = "consumed"

    /** Keep at most this many consumed crash files. */
    private const val KEEP_CONSUMED = 20

    /** ...and none older than this (30 days). */
    private const val PRUNE_AGE_MS = 30L * 24 * 60 * 60 * 1000
  }

  private var installed = false

  override fun definition() = ModuleDefinition {
    Name("CrashHandler")

    // Install as early as possible — before JS bundle loads.
    OnCreate {
      installHandler()
    }

    AsyncFunction("getAndConsumePendingCrashes") { promise: Promise ->
      try {
        // Retry: OnCreate can run before reactContext exists, in which case
        // the early install silently no-ops. This is the last reliable
        // entry point, so make sure the handler ends up installed.
        installHandler()
        val crashes = readAndConsumeCrashFile()
        promise.resolve(crashes)
      } catch (e: Exception) {
        // Never let log retrieval propagate as a crash.
        promise.resolve(emptyList<Map<String, String>>())
      }
    }

    // ── Durable error-report queue (v1.0.1) ─────────────────────────────
    // Synchronous file queue in <filesDir>/zenowatch-reports/pending/:
    // every report is on disk in the same instant the error happens,
    // so a crash right afterwards cannot lose it. JS flushes it with
    // getPendingReports()/deletePendingReport() (see ReportQueue.kt).

    /** Synchronously append a worker-schema report JSON. True = on disk. */
    Function("queueReport") { reportJson: String ->
      try {
        val app = appContext.reactContext?.applicationContext ?: return@Function false
        ReportQueue.enqueue(app, reportJson)
      } catch (_: Exception) {
        false
      }
    }

    /** Session id for this app launch (one per process, shared native+JS). */
    Function("getSessionId") { ReportQueue.sessionId }

    /** All pending queued reports, oldest first (id + content). */
    AsyncFunction("getPendingReports") { promise: Promise ->
      try {
        val app = appContext.reactContext?.applicationContext
          ?: return@AsyncFunction promise.resolve(emptyList<Map<String, String>>())
        promise.resolve(ReportQueue.pendingReports(app))
      } catch (_: Exception) {
        promise.resolve(emptyList<Map<String, String>>())
      }
    }

    /** Delete one pending report after the server accepted it. */
    AsyncFunction("deletePendingReport") { id: String, promise: Promise ->
      try {
        val app = appContext.reactContext?.applicationContext
          ?: return@AsyncFunction promise.resolve(false)
        promise.resolve(ReportQueue.deleteReport(app, id))
      } catch (_: Exception) {
        promise.resolve(false)
      }
    }
  }

  private fun installHandler() {
    if (installed) return

    val app = appContext.reactContext?.applicationContext
      ?: return  // No app context yet — retried from getAndConsumePendingCrashes.

    installed = true

    val previousHandler = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
      try {
        val crashFile = writeStackTrace(app, thread, throwable)
        // Best effort: send the crash synchronously while the process
        // is dying (short timeouts, Zeno Player pattern). When the
        // server accepts it, delete the file so the JS side does not
        // send it a second time on the next launch. When the send
        // fails (offline, timeout, unclean payload), the file stays
        // and the JS reporter queues it from getPendingCrashes().
        try {
          if (crashFile != null &&
            CrashReportSender.trySendCrashFile(app, ReportQueue.sessionId, crashFile)
          ) {
            try {
              crashFile.delete()
            } catch (_: Exception) {
            }
          }
        } catch (_: Throwable) {
          // Send failure must never shadow the original crash.
        }
      } catch (_: Throwable) {
        // Best-effort — never shadow the original crash.
      }
      // Hand off to the platform's crash dialog / process termination.
      if (previousHandler != null) {
        previousHandler.uncaughtException(thread, throwable)
      } else {
        Process.killProcess(Process.myPid())
      }
    }
  }

  private fun crashDir(app: android.content.Context): File {
    return File(app.cacheDir, DIR_NAME).also { if (!it.exists()) it.mkdirs() }
  }

  private fun consumedDir(app: android.content.Context): File {
    return File(crashDir(app), CONSUMED_NAME).also {
      if (!it.exists()) it.mkdirs()
    }
  }

  private fun writeStackTrace(
    app: android.content.Context,
    thread: Thread,
    t: Throwable,
  ): File? {
    val dir = crashDir(app)
    if (!dir.exists()) dir.mkdirs()

    val ts = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
    val crashFile = File(dir, "zenowatch-crash-$ts-${Process.myPid()}.txt")

    val sw = StringWriter()
    PrintWriter(sw).use { pw ->
      pw.println("Zeno Watch native crash")
      pw.println("Thread: ${thread.name} (${thread.id})")
      pw.println("Date: ${Date()}")
      pw.println("App: ${app.packageName}")
      pw.println(
        "Device: ${Build.MANUFACTURER} ${Build.MODEL}",
      )
      pw.println(
        "Android: ${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT})",
      )
      pw.println(
        "ABI: ${Build.SUPPORTED_ABIS?.joinToString(",") ?: "unknown"}",
      )
      pw.println()
      pw.println("Stack trace:")
      t.printStackTrace(pw)
    }

    return try {
      crashFile.writeText(sw.toString())
      crashFile
    } catch (_: Exception) {
      null
    }
  }

  /** Reads every crash file in <cacheDir>/zenowatch-crashes/, returns its
   *  filename+content, then moves the file into <cacheDir>/zenowatch-crashes/consumed/
   *  so it doesn't reappear on the next launch. */
  private fun readAndConsumeCrashFile(): List<Map<String, String>> {
    val app = appContext.reactContext?.applicationContext ?: return emptyList()
    val dir = crashDir(app)
    if (!dir.exists() || !dir.isDirectory) return emptyList()

    val consumed = consumedDir(app)
    if (!consumed.exists()) consumed.mkdirs()

    val results = mutableListOf<Map<String, String>>()
    val files = dir.listFiles { f ->
      f.isFile && f.name.endsWith(".txt")
    }?.sortedBy { it.lastModified() } ?: return emptyList()

    for (file in files) {
      try {
        val content = file.readText()
        results.add(
          mapOf(
            "filename" to file.name,
            "content" to content,
          ),
        )
        // Move aside so it doesn't reappear.
        val target = File(consumed, file.name)
        if (!file.renameTo(target)) {
          // Fallback: copy then delete original.
          file.copyTo(target, overwrite = true)
          file.delete()
        }
      } catch (_: Exception) {
        // Skip malformed files.
      }
    }

    pruneConsumedCrashes(consumed)
    return results
  }

  /** Bound the consumed/ directory: keep the newest {@link KEEP_CONSUMED}
   *  files and drop anything older than {@link PRUNE_AGE_MS}, so crash
   *  artifacts can't grow without limit in cache storage. */
  private fun pruneConsumedCrashes(consumed: File) {
    try {
      val files = consumed.listFiles { f -> f.isFile } ?: return
      val cutoff = System.currentTimeMillis() - PRUNE_AGE_MS
      files
        .sortedByDescending { it.lastModified() }
        .forEachIndexed { index, file ->
          if (index >= KEEP_CONSUMED || file.lastModified() < cutoff) {
            try {
              file.delete()
            } catch (_: Exception) {
              // ignore
            }
          }
        }
    } catch (_: Exception) {
      // Pruning is best-effort.
    }
  }
}