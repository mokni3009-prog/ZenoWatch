package expo.modules.crashhandler

import android.content.Context
import java.io.File
import java.util.UUID

/**
 * Durable on-device report queue — the "no error is ever lost" store.
 *
 * Every error report (JS, React, native-crash fallback, player error,
 * feature error) is written here SYNCHRONOUSLY as one JSON file per
 * report, in the same instant the error happens — before any network
 * attempt, before any async storage write. A crash or force-stop
 * immediately afterwards cannot lose it: the file is already on disk.
 *
 * Location: <filesDir>/zenowatch-reports/pending/ (NOT cacheDir:
 * filesDir is never reclaimed by the OS under storage pressure, while
 * cacheDir can be). Files are plain worker-schema payload JSON as
 * built by the JS reporter (already scrubbed) or by
 * [CrashReportSender] (scrubbed natively).
 *
 * Privacy: nothing is written unless it is clean. [enqueue] re-scans
 * the payload with [ReportScrubber] and refuses (returns false) any
 * payload that still contains a user-data pattern after scrubbing.
 * The JS side scrubs before enqueueing; this is the second scrub
 * (before save). The flush path scrubs/verifies a third time
 * (before send) on the JS side.
 *
 * Bounds: at most [MAX_PENDING] files (100). When full, the oldest
 * files are pruned first so the newest errors still get in.
 *
 * Session: [sessionId] is generated once per process (object init)
 * and shared by the native crash path and the JS reporter (via
 * getSessionId), so every report from one app launch carries the
 * same session id.
 */
object ReportQueue {

    private const val DIR_NAME = "zenowatch-reports"
    private const val PENDING_NAME = "pending"
    const val MAX_PENDING = 100

    /** One session id per process launch, shared native + JS. */
    val sessionId: String = UUID.randomUUID().toString()

    private fun pendingDir(context: Context): File {
        return File(File(context.filesDir, DIR_NAME), PENDING_NAME)
            .also { if (!it.exists()) it.mkdirs() }
    }

    /**
     * Synchronously append a report payload (worker-schema JSON) to
     * the durable queue. Returns true when the file is on disk.
     * Never throws. Refuses payloads that are not clean.
     */
    fun enqueue(context: Context, reportJson: String): Boolean {
        return try {
            if (reportJson.isEmpty()) return false
            // Second scrub gate (before save): the JS reporter already
            // scrubbed, but never trust a single layer with user data.
            if (!ReportScrubber.isClean(reportJson)) return false
            val dir = pendingDir(context)
            pruneIfNeeded(dir)
            val id = "${System.currentTimeMillis()}-${UUID.randomUUID()}"
            val file = File(dir, "$id.json")
            file.writeText(reportJson)
            true
        } catch (_: Exception) {
            false
        }
    }

    /** All pending reports, oldest first: id = filename. */
    fun pendingReports(context: Context): List<Map<String, String>> {
        return try {
            val dir = pendingDir(context)
            if (!dir.exists()) return emptyList()
            val files = dir.listFiles { f ->
                f.isFile && f.name.endsWith(".json")
            }?.sortedBy { it.lastModified() } ?: return emptyList()
            files.mapNotNull { file ->
                try {
                    mapOf(
                        "id" to file.name,
                        "content" to file.readText(),
                    )
                } catch (_: Exception) {
                    null
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Delete one pending report after it was accepted by the server.
     * The id must be a plain filename inside the pending dir —
     * anything else (path separators, "..") is refused.
     */
    fun deleteReport(context: Context, id: String): Boolean {
        return try {
            if (id.isEmpty() || id.contains("/") || id.contains("\\") ||
                id.contains("..")
            ) {
                return false
            }
            val file = File(pendingDir(context), id)
            if (!file.exists() || !file.isFile) return false
            file.delete()
        } catch (_: Exception) {
            false
        }
    }

    /** Keep the queue within [MAX_PENDING]: drop the oldest first. */
    private fun pruneIfNeeded(dir: File) {
        try {
            val files = dir.listFiles { f ->
                f.isFile && f.name.endsWith(".json")
            }?.sortedBy { it.lastModified() } ?: return
            if (files.size < MAX_PENDING) return
            val excess = files.size - MAX_PENDING + 1
            files.take(excess).forEach { file ->
                try {
                    file.delete()
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
            // Pruning is best-effort.
        }
    }
}
