package expo.modules.tvplayer

import org.json.JSONArray
import org.json.JSONObject

/**
 * Structured player-error envelope.
 *
 * The native player error path can only carry a String to JS:
 * PlayerController.Callbacks.onError(message: String) is forwarded
 * opaquely by TvPlayerView (which this change must not touch), so the
 * structured details travel INSIDE that string as a small JSON
 * envelope:
 *
 *   {"v":1,"display":"<human message, as before>",
 *    "engine":"exoplayer"|"vlc","code":1002,
 *    "codeName":"ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
 *    "mime":"application/x-mpegURL","streamType":"live"|"vod",
 *    "positionMs":1234,"durationMs":0,"isPlaying":false,
 *    "consecutiveErrors":2,"switches":[...]}
 *
 * JS parses it with parsePlayerErrorMessage() (client/lib/errorReporter.ts)
 * and falls back to treating the whole string as a plain display
 * message when it is not an envelope, so old/plain messages keep
 * working. The envelope carries NO user data: no URL (only the MIME
 * derived from its extension), no titles, no credentials.
 *
 * PlayerManager enriches the envelope on its way through
 * (authoritative engine, consecutive-error count, engine-switch
 * history) before forwarding it to TvPlayerView.
 */
object PlayerErrorEnvelope {

    private const val VERSION = 1

    /**
     * Encode a display message + detail fields as an envelope string.
     * Never throws: on any failure it returns the plain display
     * message, so the error path can never break playback reporting.
     */
    fun encode(displayMessage: String, fields: Map<String, Any?> = emptyMap()): String {
        return try {
            val obj = JSONObject()
            obj.put("v", VERSION)
            obj.put("display", displayMessage)
            for ((key, value) in fields) {
                when (value) {
                    null -> { /* skip nulls — keeps the envelope small */ }
                    is Number, is Boolean, is String -> obj.put(key, value)
                    is JSONArray -> obj.put(key, value)
                    is JSONObject -> obj.put(key, value)
                    is List<*> -> obj.put(key, JSONArray(value))
                    is Map<*, *> -> obj.put(key, JSONObject(value))
                    else -> obj.put(key, value.toString())
                }
            }
            obj.toString()
        } catch (_: Exception) {
            displayMessage
        }
    }

    /** True when [message] looks like a v1 envelope. */
    fun isEnvelope(message: String?): Boolean {
        if (message == null) return false
        val trimmed = message.trimStart()
        return trimmed.startsWith("{\"v\":1") || trimmed.startsWith("{\"v\": 1")
    }

    /** Parse an envelope, or null when [message] is a plain message. */
    fun decode(message: String): JSONObject? {
        return try {
            if (!isEnvelope(message)) return null
            val obj = JSONObject(message)
            if (obj.optInt("v", 0) != VERSION) return null
            if (!obj.has("display")) return null
            obj
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Return [message] with [extra] fields merged in (overwriting
     * same-named fields). Plain messages are wrapped into a fresh
     * envelope with the message as display. Never throws.
     */
    fun enrich(message: String, extra: Map<String, Any?>): String {
        return try {
            val decoded = decode(message)
            if (decoded == null) {
                return encode(message, extra)
            }
            for ((key, value) in extra) {
                when (value) {
                    null -> decoded.remove(key)
                    is Number, is Boolean, is String -> decoded.put(key, value)
                    is JSONArray -> decoded.put(key, value)
                    is JSONObject -> decoded.put(key, value)
                    is List<*> -> decoded.put(key, JSONArray(value))
                    is Map<*, *> -> decoded.put(key, JSONObject(value))
                    else -> decoded.put(key, value.toString())
                }
            }
            decoded.toString()
        } catch (_: Exception) {
            message
        }
    }

    /** MIME type from a URL's extension only (never the URL itself). */
    fun mimeFromUrl(url: String): String? {
        val lower = url.lowercase().split("?")[0]
        return when {
            lower.endsWith(".m3u8") || lower.endsWith(".m3u") -> "application/x-mpegURL"
            lower.endsWith(".mpd") -> "application/dash+xml"
            lower.endsWith(".ts") -> "video/mp2t"
            lower.endsWith(".mp4") || lower.endsWith(".m4s") -> "video/mp4"
            lower.endsWith(".mkv") || lower.endsWith(".webm") -> "video/x-matroska"
            lower.endsWith(".mp3") -> "audio/mpeg"
            lower.endsWith(".aac") -> "audio/aac"
            lower.endsWith(".flv") || lower.endsWith(".f4v") -> "video/x-flv"
            lower.endsWith(".avi") -> "video/x-msvideo"
            lower.endsWith(".wav") -> "audio/wav"
            lower.endsWith(".ogg") || lower.endsWith(".oga") -> "audio/ogg"
            lower.endsWith(".ism/") || lower.endsWith(".ismc") ||
                lower.contains(".ism/manifest") -> "application/vnd.ms-sstr+xml"
            else -> null
        }
    }

    /**
     * Live vs VOD from the known duration: live streams report an
     * unknown/zero duration, VOD reports a positive one. Best effort
     * — the JS side refines it with its own isLive prop.
     */
    fun streamTypeFromDuration(durationMs: Long): String {
        return if (durationMs > 0) "vod" else "live"
    }
}
