package expo.modules.crashhandler

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Synchronous crash-report sender (crash path only).
 *
 * Mirrors the Zeno Player ErrorReporter pattern: when the process is
 * dying, an async send would never finish, so the crash handler POSTs
 * synchronously with short timeouts, then chains to the previous
 * default handler. Never throws — any failure just means "keep the
 * crash file, the JS side will queue it on the next launch".
 *
 * Payload follows the shared crash-reporter worker schema
 * (~/workspace/apps/zeno-play/crash-reporter/worker.js):
 *   POST /report, no key. Fields: type (≤32), message (required,
 *   ≤2000), stacktrace (≤32768), app_version, version_code,
 *   device_model, device_brand, android_version, sdk_int,
 *   context (JSON ≤4096). There is NO `app` field in the schema —
 *   the app is identified by context.app = "zeno-watch" and by the
 *   `zenowatch-` prefix on `type`.
 *
 * Privacy: message + stacktrace go through [ReportScrubber] first;
 * a report that cannot be cleaned is dropped (returns false).
 */
object CrashReportSender {

    private const val ENDPOINT =
        "https://zeno-crash-reporter.streammaster.workers.dev/report"

    /** Short timeouts — the process is dying, waiting is pointless. */
    private const val CONNECT_TIMEOUT_MS = 5000
    private const val READ_TIMEOUT_MS = 5000

    private const val MAX_MESSAGE_LEN = 2000
    private const val MAX_STACK_LEN = 32768
    private const val MAX_CONTEXT_JSON_LEN = 4096

    data class AppInfo(val versionName: String, val versionCode: Long)

    fun getAppInfo(context: Context): AppInfo {
        return try {
            val pm = context.packageManager
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(
                    context.packageName,
                    PackageManager.PackageInfoFlags.of(0),
                )
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(context.packageName, 0)
            }
            val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
            AppInfo(info.versionName ?: "unknown", code)
        } catch (_: Exception) {
            AppInfo("unknown", 0L)
        }
    }

    /**
     * Build the worker-schema JSON payload. Returns null when any
     * field cannot be cleaned — the caller must drop the report.
     */
    fun buildPayload(
        context: Context,
        type: String,
        message: String,
        stacktrace: String?,
        sessionId: String,
        extraContext: Map<String, Any?> = emptyMap(),
    ): String? {
        val cleanMessage = ReportScrubber.scrubAndVerify(
            message.take(MAX_MESSAGE_LEN),
        ) ?: return null
        val cleanStack = if (stacktrace == null) {
            ""
        } else {
            ReportScrubber.scrubAndVerify(stacktrace.take(MAX_STACK_LEN))
                ?: return null
        }
        val appInfo = getAppInfo(context)
        val ctx = JSONObject().apply {
            put("app", "zeno-watch")
            put("session_id", sessionId)
            put("ts", System.currentTimeMillis())
            for ((k, v) in extraContext) {
                when (v) {
                    null -> put(k, JSONObject.NULL)
                    is Number, is Boolean -> put(k, v)
                    is String -> {
                        val clean = ReportScrubber.scrubAndVerify(v)
                            ?: return null
                        put(k, clean)
                    }
                    else -> {
                        val clean = ReportScrubber.scrubAndVerify(v.toString())
                            ?: return null
                        put(k, clean)
                    }
                }
            }
        }
        val ctxString = ctx.toString()
        if (ctxString.length > MAX_CONTEXT_JSON_LEN) return null

        return JSONObject().apply {
            put("type", type.take(32))
            put("message", cleanMessage)
            put("stacktrace", cleanStack)
            put("app_version", appInfo.versionName.take(32))
            put("version_code", appInfo.versionCode)
            put("device_model", Build.MODEL ?: "unknown")
            put("device_brand", Build.MANUFACTURER ?: "unknown")
            put("android_version", Build.VERSION.RELEASE ?: "unknown")
            put("sdk_int", Build.VERSION.SDK_INT)
            put("context", ctx)
        }.toString()
    }

    /** Blocking POST. Returns true only on HTTP 2xx. Never throws. */
    fun sendSync(payloadJson: String): Boolean {
        var connection: HttpURLConnection? = null
        return try {
            val url = URL(ENDPOINT)
            connection = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("User-Agent", "ZenoWatch/1.0")
            }
            connection.outputStream.use { out ->
                out.write(payloadJson.toByteArray(Charsets.UTF_8))
                out.flush()
            }
            val code = connection.responseCode
            // Drain the body so the connection can be reused/closed cleanly.
            try {
                (if (code in 200..299) connection.inputStream else connection.errorStream)
                    ?.bufferedReader()?.use { it.readText() }
            } catch (_: Exception) {
            }
            code in 200..299
        } catch (_: Exception) {
            false
        } finally {
            try {
                connection?.disconnect()
            } catch (_: Exception) {
            }
        }
    }

    /**
     * Try to send a crash file written by [CrashHandlerModule] right
     * now (synchronous, crash path). The file content starts with the
     * header lines ("Zeno Watch native crash", Thread/Date/App/Device/
     * Android/ABI) then "Stack trace:" and the trace. The message is
     * the first stack-trace line (the exception class + message);
     * the whole file is the stacktrace. Returns true only if the
     * server accepted the report — the caller deletes the file then,
     * so it is not sent twice by the JS side on the next launch.
     */
    fun trySendCrashFile(
        context: Context,
        sessionId: String,
        file: File,
    ): Boolean {
        return try {
            val content = file.readText()
            val stackStart = content.indexOf("Stack trace:")
            val trace = if (stackStart >= 0) {
                content.substring(stackStart + "Stack trace:".length).trim()
            } else {
                content
            }
            val firstLine = trace.lineSequence()
                .map { it.trim() }
                .firstOrNull { it.isNotEmpty() }
                ?: "Native crash"
            val payload = buildPayload(
                context = context,
                type = "zenowatch-crash",
                message = "[ZenoWatch] native crash: $firstLine",
                stacktrace = content,
                sessionId = sessionId,
                extraContext = mapOf("source" to "native"),
            ) ?: return false
            sendSync(payload)
        } catch (_: Exception) {
            false
        }
    }
}
