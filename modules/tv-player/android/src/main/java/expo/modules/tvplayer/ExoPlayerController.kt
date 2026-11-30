package expo.modules.tvplayer

import android.content.Context
import android.graphics.SurfaceTexture
import android.media.MediaDrm
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.view.Surface
import android.view.SurfaceView
import android.view.TextureView
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.DrmInitData
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaItem.DrmConfiguration
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackGroup
import androidx.media3.common.text.CueGroup
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.drm.DefaultDrmSessionManager
import androidx.media3.exoplayer.drm.ExoMediaDrm
import androidx.media3.exoplayer.drm.FrameworkMediaDrm
import androidx.media3.exoplayer.drm.HttpMediaDrmCallback
import androidx.media3.exoplayer.drm.MediaDrmCallback
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.SampleStream
import androidx.media3.exoplayer.source.TrackGroupArray
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.trackselection.ExoTrackSelection
import androidx.media3.exoplayer.upstream.Allocator
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import okhttp3.OkHttpClient
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.TimeUnit

private val sharedOkHttpClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    // 30s read timeout (was 15s): matches the native fetchPlaylist client
    // (TvPlayerModule) — a slow first byte on a live stream must not fail
    // the whole playback while the playlist fetch tolerates twice as long.
    .readTimeout(30, TimeUnit.SECONDS)
    .build()

/**
 * Defensive retry policy for *playback-layer* loads only (manifests,
 * segments, keys). Retries IO failures — timeouts (2008), TLS (2007),
 * unspecified IO (2000), HTTP status (2004, incl. an intermittent 884 on
 * the *stream* endpoint) and parse failures — twice with a short delay,
 * then gives up so onPlayerError / the HLS fallback can take over.
 *
 * This deliberately does NOT touch the M3U playlist path: the 884
 * rejection lives only in TvPlayerModule.fetchPlaylist and m3u-parser and
 * stays rejected as before.
 */
@UnstableApi
private class IptvLoadErrorHandlingPolicy : LoadErrorHandlingPolicy {
    // No fallback: single-source IPTV streams have no alternate location
    // or track to fall back to — retry the same load instead.
    override fun getFallbackSelectionFor(
        fallbackOptions: LoadErrorHandlingPolicy.FallbackOptions,
        loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo,
    ): LoadErrorHandlingPolicy.FallbackSelection? = null

    override fun getRetryDelayMsFor(
        loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo,
    ): Long {
        // LoadErrorInfo.exception is always an IOException by construction.
        // errorCount counts failures so far (1 = first failure): allow 2 retries.
        if (loadErrorInfo.errorCount > 2) return C.TIME_UNSET
        return 1000L * loadErrorInfo.errorCount
    }

    override fun getMinimumLoadableRetryCount(dataType: Int): Int = 2
}

private const val DEFAULT_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

private fun isRawClearKey(value: String): Boolean {
    val parts = value.split(":")
    if (parts.size != 2) return false

    fun isHex(s: String): Boolean =
        s.length == 32 && s.all { it in "0123456789abcdefABCDEF" }

    fun isBase64Url(s: String): Boolean {
        val stripped = s.trimEnd('=')
        if (stripped.length != 22 && stripped.length != 24) return false
        return stripped.all { it in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" }
    }

    return parts.all { isHex(it) } || parts.all { isBase64Url(it) }
}

private fun isClearKeyJson(value: String): Boolean {
    val trimmed = value.trimStart()
    if (!trimmed.startsWith("{")) return false
    if (!trimmed.contains("\"keys\"")) return false
    return trimmed.contains("\"kty\"") &&
        trimmed.contains("\"kid\"") &&
        trimmed.contains("\"k\"")
}

private fun hexToByteArray(hex: String): ByteArray {
    val cleanHex = hex.lowercase()
    require(cleanHex.length % 2 == 0) { "Hex string must have even length" }
    return ByteArray(cleanHex.length / 2) { i ->
        cleanHex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
}

private fun normalizeToBase64Url(value: String): String? {
    val stripped = value.trimEnd('=')
    val isHex = value.length == 32 && value.all { it in "0123456789abcdefABCDEF" }
    return if (isHex) {
        val bytes = hexToByteArray(value)
        Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    } else if (stripped.length == 22 || stripped.length == 24) {
        if (stripped.all { it in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" }) {
            stripped
        } else null
    } else {
        null
    }
}

private fun buildClearKeyPssh(keyId: String): ByteArray {
    val stripped = keyId.trimEnd('=')
    val keyIdBytes = if (stripped.length == 22 || stripped.length == 24) {
        Base64.decode(keyId, Base64.URL_SAFE or Base64.NO_WRAP)
    } else {
        hexToByteArray(keyId)
    }

    require(keyIdBytes.size == 16) {
        "ClearKey KID must be exactly 16 bytes (128 bits), got ${keyIdBytes.size} bytes"
    }

    val clearKeyUuid = byteArrayOf(
        0x10, 0x77, 0xef.toByte(), 0xec.toByte(),
        0xc0.toByte(), 0xb2.toByte(), 0x4d, 0x02,
        0xac.toByte(), 0xe3.toByte(), 0x3c, 0x1e,
        0x52, 0xe2.toByte(), 0xfb.toByte(), 0x4b,
    )
    val kidCount = 1
    val dataSize = 0
    val boxSize = 4 + 4 + 4 + 16 + 4 + keyIdBytes.size + 4
    val buf = ByteBuffer.allocate(boxSize).order(java.nio.ByteOrder.BIG_ENDIAN)
    buf.putInt(boxSize)
    buf.put("pssh".toByteArray(Charsets.US_ASCII))
    buf.put(1)
    buf.put(byteArrayOf(0, 0, 0))
    buf.put(clearKeyUuid)
    buf.putInt(kidCount)
    buf.put(keyIdBytes)
    buf.putInt(dataSize)
    return buf.array()
}

/** Decodes a caller-supplied PSSH (base64, standard or URL-safe) to raw bytes.
 *  Returns null on failure so the caller can fall back to deriving a PSSH from
 *  the ClearKey KID. */
private fun decodePssh(value: String): ByteArray? = try {
    val normalized = value.replace('+', '-').replace('/', '_').trimEnd('=')
    val decoded = Base64.decode(normalized, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    if (decoded.isNotEmpty()) decoded else null
} catch (e: Exception) {
    Log.w("ExoPlayerController", "Invalid drmPssh encoding: ${e.message}")
    null
}

/** Extracts the first "kid" from a ClearKey JSON document so we can build a
 *  PSSH box when the key was supplied as embedded JSON (not raw kid:key). */
private fun extractFirstClearKeyKid(json: String): String? {
    return try {
        val obj = org.json.JSONObject(json)
        val keys = obj.optJSONArray("keys") ?: return null
        if (keys.length() == 0) return null
        val kid = keys.getJSONObject(0).optString("kid", "")
        kid.takeIf { it.isNotEmpty() }
    } catch (e: Exception) {
        Log.w("ExoPlayerController", "Failed to parse ClearKey JSON for KID: ${e.message}")
        null
    }
}

private class LocalClearKeyCallback(
    keyIdHex: String,
    keyHex: String,
) : MediaDrmCallback {

    private val keyIdB64: String
    private val keyB64: String

    init {
        keyIdB64 = normalizeToBase64Url(keyIdHex)
            ?: throw IllegalArgumentException("Invalid ClearKey keyId encoding: $keyIdHex")
        keyB64 = normalizeToBase64Url(keyHex)
            ?: throw IllegalArgumentException("Invalid ClearKey key encoding: $keyHex")
    }

    override fun executeProvisionRequest(
        uuid: UUID,
        request: ExoMediaDrm.ProvisionRequest,
    ): MediaDrmCallback.Response {
        throw UnsupportedOperationException("ClearKey provisioning not supported")
    }

    override fun executeKeyRequest(
        uuid: UUID,
        request: ExoMediaDrm.KeyRequest,
    ): MediaDrmCallback.Response {
        Log.d(TAG, "LocalClearKeyCallback: returning embedded key for ClearKey")
        return MediaDrmCallback.Response(
            """{"keys":[{"kty":"oct","kid":"$keyIdB64","k":"$keyB64"}]}"""
                .toByteArray(Charsets.UTF_8),
        )
    }

    companion object {
        private const val TAG = "ExoPlayerController"
    }
}

private class LocalClearKeyJsonCallback(
    private val jsonResponse: String,
) : MediaDrmCallback {

    override fun executeProvisionRequest(
        uuid: UUID,
        request: ExoMediaDrm.ProvisionRequest,
    ): MediaDrmCallback.Response {
        throw UnsupportedOperationException("ClearKey provisioning not supported")
    }

    override fun executeKeyRequest(
        uuid: UUID,
        request: ExoMediaDrm.KeyRequest,
    ): MediaDrmCallback.Response {
        Log.d(TAG, "LocalClearKeyJsonCallback: returning embedded JSON for ClearKey")
        return MediaDrmCallback.Response(jsonResponse.toByteArray(Charsets.UTF_8))
    }

    companion object {
        private const val TAG = "ExoPlayerController"
    }
}

/**
 * Result of probing the platform Widevine CDM for diagnostics.
 * - [mediaDrm]: the constructed CDM, reused as the DRM session manager's
 *   provider so we don't open a second CDM just for the probe. Null when the
 *   device has no Widevine CDM at all.
 * - [securityLevel]: the CDM's reported security level (e.g. "L1", "L3") or
 *   a short label describing why it's unavailable. Surfaced in DRM playback
 *   errors so a black-screen DRM failure is diagnosable.
 */
@UnstableApi
private data class WidevineProbe(
    val mediaDrm: ExoMediaDrm?,
    val securityLevel: String,
)

/**
 * Probes the platform Widevine CDM for diagnostics (security level, vendor,
 * description, version). Returns the constructed [ExoMediaDrm] instance
 * so the caller can reuse it as the [DefaultDrmSessionManager] provider
 * (avoids constructing a second CDM just for the probe).
 *
 * On devices without a Widevine CDM, [FrameworkMediaDrm.DEFAULT_PROVIDER.acquireExoMediaDrm]
 * throws and we log a clear "not available" line — the subsequent session creation will
 * then fail with a [PlaybackException] that surfaces in the player error path
 * rather than silently producing a black screen.
 */
@UnstableApi
private fun probeWidevineCdm(): WidevineProbe {
    return try {
        val mediaDrm = FrameworkMediaDrm.DEFAULT_PROVIDER.acquireExoMediaDrm(C.WIDEVINE_UUID)
        fun prop(name: String): String = try {
            mediaDrm.getPropertyString(name)
        } catch (e: Exception) {
            "unknown"
        }
        val securityLevel = prop("securityLevel").ifEmpty { "unknown" }
        Log.i(
            "ExoPlayerController",
            "Widevine CDM probe: securityLevel=$securityLevel, " +
                "vendor=${prop(MediaDrm.PROPERTY_VENDOR)}, " +
                "description=${prop(MediaDrm.PROPERTY_DESCRIPTION)}, " +
                "version=${prop(MediaDrm.PROPERTY_VERSION)}",
        )
        WidevineProbe(mediaDrm, securityLevel)
    } catch (e: Exception) {
        Log.w(
            "ExoPlayerController",
            "Widevine CDM not available on this device — DRM playback will fail: ${e.message}",
        )
        WidevineProbe(null, "not-available")
    }
}

@UnstableApi
private class PsshInjectingMediaSourceFactory(
    private val delegate: MediaSource.Factory,
    private val psshData: ByteArray,
) : MediaSource.Factory {

    private val drmInitData = DrmInitData(
        listOf(DrmInitData.SchemeData(C.CLEARKEY_UUID, "cenc", psshData)),
    )

    override fun createMediaSource(mediaItem: MediaItem): MediaSource {
        val source = delegate.createMediaSource(mediaItem)
        return PsshInjectingMediaSource(source, drmInitData)
    }

    override fun setDrmSessionManagerProvider(
        drmSessionManagerProvider: androidx.media3.exoplayer.drm.DrmSessionManagerProvider,
    ): MediaSource.Factory {
        return PsshInjectingMediaSourceFactory(
            delegate.setDrmSessionManagerProvider(drmSessionManagerProvider),
            psshData,
        )
    }

    override fun setLoadErrorHandlingPolicy(
        loadErrorHandlingPolicy: LoadErrorHandlingPolicy,
    ): MediaSource.Factory {
        return PsshInjectingMediaSourceFactory(
            delegate.setLoadErrorHandlingPolicy(loadErrorHandlingPolicy),
            psshData,
        )
    }

    override fun getSupportedTypes(): IntArray = delegate.supportedTypes
}

@UnstableApi
private class PsshInjectingMediaSource(
    private val delegate: MediaSource,
    private val drmInitData: DrmInitData,
) : MediaSource by delegate {

    override fun createPeriod(
        id: MediaSource.MediaPeriodId,
        allocator: Allocator,
        startPositionUs: Long,
    ): MediaPeriod {
        val period = delegate.createPeriod(id, allocator, startPositionUs)
        return PsshInjectingMediaPeriod(period, drmInitData)
    }

    override fun releasePeriod(mediaPeriod: MediaPeriod) {
        if (mediaPeriod is PsshInjectingMediaPeriod) {
            delegate.releasePeriod(mediaPeriod.delegate)
        } else {
            delegate.releasePeriod(mediaPeriod)
        }
    }
}

@UnstableApi
private class PsshInjectingMediaPeriod(
    val delegate: MediaPeriod,
    private val drmInitData: DrmInitData,
) : MediaPeriod by delegate {

    private var injectedTrackGroups: TrackGroupArray? = null
    private val injectedToOriginal = HashMap<TrackGroup, TrackGroup>()

    override fun getTrackGroups(): TrackGroupArray {
        injectedTrackGroups?.let { return it }

        val original = delegate.trackGroups
        val injectedGroups = Array(original.length) { groupIndex ->
            val group = original[groupIndex]
            val injectedTracks = Array(group.length) { trackIndex ->
                group.getFormat(trackIndex).buildUpon()
                    .setDrmInitData(drmInitData)
                    .build()
            }
            TrackGroup(*injectedTracks).also { injectedToOriginal[it] = group }
        }
        val result = TrackGroupArray(*injectedGroups)
        injectedTrackGroups = result
        return result
    }

    override fun selectTracks(
        selections: Array<out ExoTrackSelection?>,
        mayRetainStreamFlags: BooleanArray,
        streams: Array<out SampleStream?>,
        streamResetFlags: BooleanArray,
        positionUs: Long,
    ): Long {
        val mappedSelections = Array(selections.size) { i ->
            val sel = selections[i] ?: return@Array null
            val originalGroup = injectedToOriginal[sel.trackGroup] ?: return@Array sel
            object : ExoTrackSelection by sel {
                override fun getTrackGroup(): TrackGroup = originalGroup
            }
        }
        @Suppress("UNCHECKED_CAST")
        return delegate.selectTracks(
            mappedSelections as Array<ExoTrackSelection?>,
            mayRetainStreamFlags,
            streams as Array<SampleStream?>,
            streamResetFlags,
            positionUs,
        )
    }
}

@UnstableApi
class ExoPlayerController(
    private val context: Context,
) : PlayerController {

    private var exoPlayer: ExoPlayer? = null
    private var callbacks: PlayerController.Callbacks? = null
    private var surfaceView: SurfaceView? = null
    private var textureView: TextureView? = null
    // When set, the player renders through media3 PlayerView (mobile / PiP).
    private var playerView: androidx.media3.ui.PlayerView? = null

    private var currentUrl: String = ""
    private var currentHeaders: Map<String, String> = emptyMap()
    private var currentDrmType: String? = null
    private var currentDrmLicenseUrl: String? = null
    private var currentDrmLicenseKey: String? = null
    private var currentDrmHeaders: Map<String, String>? = null
    private var currentDrmPssh: String? = null
    private var currentAutoPlay: Boolean = true
    // Most recent Widevine security level probed at load time (e.g. "L1",
    // "L3", "unknown", "not-available"). Appended to DRM playback errors so a
    // black-screen DRM failure is diagnosable without logcat.
    private var lastWidevineSecurityLevel: String? = null
    private var savedPosition: Long = 0L
    private var pendingHlsFallback = false
    // MIME sniffed from the first bytes of the stream (null = not sniffed,
    // or sniffing failed — buildPlayer() then falls back to URL detection).
    private var sniffedMimeType: String? = null
    // Monotonic generation: a sniff result posted to the main thread only
    // builds the player when its generation still matches the latest load().
    private var loadGeneration = 0
    // play()/seekTo() issued while a sniff is still in flight (player not
    // built yet) are replayed in buildPlayer() instead of being dropped —
    // PlayerManager.switchEngine() calls load() then seekTo()/play().
    private var pendingPlayAfterBuild = false
    private var pendingSeekMs: Long? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    // Pending system-media metadata (channel title / now-playing / logo).
    // Applied as *playlist* metadata so the notification / lock screen /
    // control center update without touching the playing item (no rebuffer).
    // Our MediaItems are built without item-level metadata, so the playlist
    // metadata is what Media3 surfaces via player.mediaMetadata.
    private var pendingMediaTitle: String? = null
    private var pendingMediaArtist: String? = null
    private var pendingArtworkUri: String? = null

    private var currentTextureSurface: Surface? = null
    private var currentSurfaceTextureListener: TextureView.SurfaceTextureListener? = null

    @Volatile
    private var released = false

    companion object {
        private const val TAG = "ExoPlayerController"
    }

    override fun setCallbacks(callbacks: PlayerController.Callbacks) {
        this.callbacks = callbacks
    }

    override fun load(
        url: String,
        headers: Map<String, String>,
        drmType: String?,
        drmLicenseUrl: String?,
        drmLicenseKey: String?,
        drmHeaders: Map<String, String>?,
        drmPssh: String?,
        autoPlay: Boolean,
    ) {
        Log.d(TAG, "Loading URL: $url with DRM: ${drmType ?: "none"}")
        currentUrl = url
        currentHeaders = headers
        currentDrmType = drmType
        currentDrmLicenseUrl = drmLicenseUrl
        currentDrmLicenseKey = drmLicenseKey
        currentDrmHeaders = drmHeaders
        currentDrmPssh = drmPssh
        currentAutoPlay = autoPlay
        pendingPlayAfterBuild = false
        pendingSeekMs = null
        sniffedMimeType = null
        loadGeneration++
        val generation = loadGeneration
        // Fast path: MIME confidently known from the URL (extension or
        // output= query param), HLS fallback already decided, or a
        // non-HTTP(S) URL — build immediately, zero added latency.
        if (pendingHlsFallback || getStreamMimeType(url) != null || !isHttpUrl(url)) {
            buildPlayer()
            return
        }
        // Unknown format: sniff the first bytes on a background thread
        // (never on the caller thread — load() may run on the main thread
        // and a network call there would throw). Any sniff failure yields
        // null and buildPlayer() falls back to the previous behaviour, so
        // sniffing can delay a load by at most its short timeout, never
        // break it. Stale results (newer load / release) are dropped by
        // the generation check.
        val sniffUrl = url
        val sniffHeaders = headers
        Thread {
            val sniffed = sniffStreamMimeType(sniffUrl, sniffHeaders)
            mainHandler.post {
                if (generation != loadGeneration) return@post
                sniffedMimeType = sniffed
                buildPlayer()
            }
        }.apply { isDaemon = true; start() }
    }

    override fun setVideoSurfaceView(surfaceView: SurfaceView) {
        if (playerView != null) return // PlayerView owns the surface
        this.surfaceView = surfaceView
        exoPlayer?.setVideoSurfaceView(surfaceView)
    }

    override fun setTextureView(textureView: TextureView) {
        if (playerView != null) return // PlayerView owns the surface
        this.textureView = textureView
        exoPlayer?.let { attachTextureView(it, textureView) }
    }

    override fun setPlayerView(view: androidx.media3.ui.PlayerView?) {
        // Binding through PlayerView is mutually exclusive with a raw surface:
        // PlayerView manages its own surface + aspect lifecycle (robust PiP).
        playerView?.player = null
        playerView = view
        if (view != null) {
            surfaceView = null
            textureView = null
            releaseTextureSurface()
        }
        exoPlayer?.let { view?.player = it }
    }

    override fun clearVideoSurface() {
        // When rendering through PlayerView, PlayerView owns the surface
        // lifecycle and detaches/reattaches it internally around PiP. Manually
        // nulling the surface here would fight PlayerView and cause the
        // black / mis-scaled frame on PiP re-entry.
        if (playerView != null) return
        exoPlayer?.let {
            it.setVideoSurface(null)
            it.setVideoSurfaceView(null)
        }
        releaseTextureSurface()
    }

    override fun play() {
        // Player may not exist yet while a content sniff is in flight —
        // queue the play instead of dropping it (see pendingPlayAfterBuild).
        val player = exoPlayer
        if (player != null) player.play() else pendingPlayAfterBuild = true
        Log.d(TAG, "play() called")
    }

    override fun pause() {
        val player = exoPlayer
        if (player != null) player.pause() else pendingPlayAfterBuild = false
        Log.d(TAG, "pause() called")
    }

    override fun seekTo(positionMs: Long) {
        val player = exoPlayer
        if (player != null) player.seekTo(positionMs) else pendingSeekMs = positionMs
    }

    override fun setVolume(volume: Float) {
        exoPlayer?.volume = volume
    }

    override fun selectAudioTrack(groupIndex: Int, trackIndex: Int) {
        val player = exoPlayer ?: return
        val tracks = player.currentTracks
        val group = tracks.groups.getOrNull(groupIndex) ?: return
        if (group.type != C.TRACK_TYPE_AUDIO) {
            Log.w(TAG, "selectAudioTrack: group $groupIndex is not audio (type=${group.type})")
            return
        }
        player.trackSelectionParameters = player.trackSelectionParameters
            .buildUpon()
            .setOverrideForType(
                androidx.media3.common.TrackSelectionOverride(group.mediaTrackGroup, trackIndex),
            )
            .build()
        Log.d(TAG, "Selected audio track: group=$groupIndex, track=$trackIndex")
    }

    override fun selectSubtitleTrack(groupIndex: Int, trackIndex: Int) {
        val player = exoPlayer ?: return
        val params = player.trackSelectionParameters.buildUpon()
        if (groupIndex < 0) {
            params.setIgnoredTextSelectionFlags(C.SELECTION_FLAG_DEFAULT)
            params.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            Log.d(TAG, "Subtitles disabled")
        } else {
            val tracks = player.currentTracks
            val group = tracks.groups.getOrNull(groupIndex) ?: return
            if (group.type != C.TRACK_TYPE_TEXT) {
                Log.w(TAG, "selectSubtitleTrack: group $groupIndex is not text (type=${group.type})")
                return
            }
            params.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            params.setOverrideForType(
                androidx.media3.common.TrackSelectionOverride(group.mediaTrackGroup, trackIndex),
            )
            Log.d(TAG, "Selected subtitle track: group=$groupIndex, track=$trackIndex")
        }
        player.trackSelectionParameters = params.build()
    }

    override fun getCurrentPosition(): Long = exoPlayer?.currentPosition ?: 0L
    override fun getDuration(): Long = exoPlayer?.duration?.takeIf { it != C.TIME_UNSET } ?: 0L
    override fun isPlaying(): Boolean = exoPlayer?.isPlaying ?: false

    /**
     * Updates the metadata shown in the system media UI (notification shade
     * player, lock screen, Quick Settings media tile, Bluetooth / Auto).
     *
     * Applied via setPlaylistMetadata() so the playing item is untouched —
     * no re-prepare, no rebuffer on live streams. Media3's notification
     * provider observes the change and refreshes automatically. Artwork is
     * passed as a URI (channel logo) and loaded async by Media3's
     * BitmapLoader. Safe to call before a player exists — values are stored
     * and applied on the next buildPlayer().
     */
    fun setMediaMetadata(title: String, artist: String, artworkUri: String?) {
        pendingMediaTitle = title.ifBlank { null }
        pendingMediaArtist = artist.ifBlank { null }
        pendingArtworkUri = artworkUri?.ifBlank { null }
        exoPlayer?.let { applyPendingMetadata(it) }
    }

    private fun applyPendingMetadata(player: ExoPlayer) {
        val title = pendingMediaTitle ?: return
        try {
            val builder = MediaMetadata.Builder().setTitle(title)
            pendingMediaArtist?.let { builder.setArtist(it) }
            pendingArtworkUri?.let { uri ->
                try {
                    builder.setArtworkUri(Uri.parse(uri))
                } catch (_: Exception) {
                    // Malformed logo URL — show title/artist without artwork.
                }
            }
            player.setPlaylistMetadata(builder.build())
            Log.d(TAG, "Applied playlist metadata: title=$title")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to apply playlist metadata: ${e.message}")
        }
    }

    fun releasePlayer(silent: Boolean = false) {
        if (released) return
        released = true
        // Invalidate any content sniff still in flight so its posted
        // buildPlayer() is dropped by the generation check in load().
        loadGeneration++
        savedPosition = getCurrentPosition()
        exoPlayer?.let { player ->
            PlayerRegistry.unregisterPlayer()
            player.removeListener(aspectRatioListener)
            player.removeListener(playerListener)
            player.removeListener(subtitleListener)
            playerView?.player = null
            player.setVideoSurface(null)
            player.setVideoSurfaceView(null)
            player.stop()
            player.release()
        }
        exoPlayer = null
        releaseTextureSurface()
        if (!silent) {
            Log.d(TAG, "Player released, saved position: $savedPosition")
        }
    }

    override fun release() {
        releasePlayer()
    }

    private fun getStreamMimeType(url: String, forceHls: Boolean = false): String? {
        if (forceHls) return "application/x-mpegURL"
        val lower = url.lowercase()
        // The format often lives in the query, not the path
        // (e.g. get.php?user=..&pass=..&output=m3u8 / &output=ts). The old
        // code stripped everything after '?' first, so these always
        // returned null and the stream was built as progressive.
        val query = lower.substringAfter("?", "")
        val outputParam = query.split("&")
            .firstOrNull { it.startsWith("output=") }
            ?.substringAfter("=")
        when (outputParam) {
            "m3u8", "m3u" -> return "application/x-mpegURL"
            "ts" -> return "video/mp2t"
        }
        // Extensions match on the path only (before '?').
        val path = lower.substringBefore("?")
        return when {
            path.endsWith(".m3u8") || path.endsWith(".m3u") -> "application/x-mpegURL"
            path.endsWith(".ts") -> "video/mp2t"
            path.endsWith(".mpd") -> "application/dash+xml"
            path.endsWith(".ism/") || path.endsWith(".ismc") ||
                path.contains(".ism/manifest") -> "application/vnd.ms-sstr+xml"
            path.endsWith(".mp4") || path.endsWith(".m4s") -> "video/mp4"
            path.endsWith(".aac") -> "audio/aac"
            path.endsWith(".mp3") -> "audio/mpeg"
            path.endsWith(".mkv") || path.endsWith(".webm") -> "video/x-matroska"
            path.endsWith(".flv") -> "video/x-flv"
            path.endsWith(".mpg") || path.endsWith(".mpeg") || path.endsWith(".mpe") -> "video/mpeg"
            path.endsWith(".3gp") -> "video/3gpp"
            path.endsWith(".avi") -> "video/x-msvideo"
            path.endsWith(".wav") -> "audio/wav"
            path.endsWith(".ogg") || path.endsWith(".oga") -> "audio/ogg"
            path.endsWith(".ac3") || path.endsWith(".ec3") -> "audio/eac3"
            path.endsWith(".f4v") -> "video/x-flv"
            lower.contains("/stream/") && lower.contains("channel") -> "video/mp2t"
            lower.contains("/play/") && lower.contains("stream") -> "video/mp2t"
            lower.contains("/live/") ||
                lower.contains("/stream/") ||
                lower.contains("/channel/") ||
                lower.contains("/hls/") ||
                lower.contains("/dash/") ||
                lower.contains("m3u8") -> "application/x-mpegURL"
            // A bare get.php (no output= param) declares no format: return
            // null so the content sniff / HLS fallback can decide from the
            // actual bytes instead of guessing.
            else -> null
        }
    }

    private fun isHttpUrl(url: String): Boolean {
        val scheme = url.lowercase().substringBefore(":", "")
        return scheme == "http" || scheme == "https"
    }

    /**
     * Content sniffing (same pattern as Zeno TV v1.0.3): fetch the first
     * bytes of the stream with the same OkHttp stack and decide HLS vs TS
     * from the actual bytes, not the URL — like libVLC does. Only called
     * when the URL gives no confident MIME.
     *
     * Fail-safe by design: short timeouts (3s connect / 3s read), at most
     * 2048 bytes read, and ANY failure (timeout, HTTP error, unreadable
     * body, unrecognized bytes) returns null so the caller falls back to
     * the previous URL-based behaviour. Sniffing can delay a load by at
     * most its timeout — it can never break playback.
     */
    private fun sniffStreamMimeType(url: String, headers: Map<String, String>): String? {
        return try {
            val sniffClient = sharedOkHttpClient.newBuilder()
                .connectTimeout(3, TimeUnit.SECONDS)
                .readTimeout(3, TimeUnit.SECONDS)
                .build()
            val requestBuilder = okhttp3.Request.Builder()
                .url(url)
                .header("User-Agent", DEFAULT_USER_AGENT)
                .header("Range", "bytes=0-2047")
            headers.filterKeys { it != "User-Agent" }
                .forEach { (k, v) -> requestBuilder.addHeader(k, v) }
            val response = sniffClient.newCall(requestBuilder.build()).execute()
            response.use { resp ->
                if (!resp.isSuccessful) {
                    Log.d(TAG, "Sniff: HTTP ${resp.code} — no MIME sniffed")
                    return null
                }
                val source = resp.body?.source() ?: return null
                val head = ByteArray(2048)
                var read = 0
                while (read < head.size) {
                    // okio read() returns Long (-1 at EOF).
                    val n = source.read(head, read, head.size - read).toInt()
                    if (n == -1) break
                    read += n
                }
                if (read == 0) return null
                val text = String(head, 0, minOf(read, 64), Charsets.UTF_8)
                    .trimStart('\uFEFF')
                when {
                    text.startsWith("#EXTM3U") -> {
                        Log.d(TAG, "Sniff: HLS manifest detected")
                        "application/x-mpegURL"
                    }
                    head[0] == 0x47.toByte() &&
                        (read < 189 || head[188] == 0x47.toByte()) -> {
                        Log.d(TAG, "Sniff: MPEG-TS sync bytes detected")
                        "video/mp2t"
                    }
                    else -> {
                        Log.d(TAG, "Sniff: unrecognized head bytes — leaving MIME unset")
                        null
                    }
                }
            }
        } catch (e: Exception) {
            Log.d(TAG, "Sniff failed (${e.message}) — falling back to URL detection")
            null
        }
    }

    private fun buildPlayer() {
        releasePlayer(silent = true)
        released = false

        val okHttpClient = sharedOkHttpClient.newBuilder()
            .addInterceptor { chain ->
                val req = chain.request().newBuilder()
                // Unified with VLC (VlcPlayerController hardcodes Chrome
                // 124): the User-Agent is ALWAYS the Chrome 124 browser
                // string. A channel-supplied UA (EXTVLCOPT / stream_headers)
                // is sent only as an extra header, never as a replacement —
                // replacing it wholesale made ExoPlayer fail on servers
                // that reject an unknown/legacy client UA while VLC kept
                // working. (This supersedes the old Jio TV "oxoo" lesson:
                // a server that needs a specific UA can still read it from
                // X-Channel-User-Agent; the primary UA stays Chrome.)
                req.header("User-Agent", DEFAULT_USER_AGENT)
                currentHeaders["User-Agent"]
                    ?.takeIf { it != DEFAULT_USER_AGENT }
                    ?.let { channelUa -> req.addHeader("X-Channel-User-Agent", channelUa) }
                currentHeaders.filterKeys { it != "User-Agent" }
                    .forEach { (k, v) -> req.addHeader(k, v) }
                chain.proceed(req.build())
            }
            .build()

        val dataSourceFactory = DefaultDataSource.Factory(
            context, OkHttpDataSource.Factory(okHttpClient),
        )

        val rawClearKeyParts = if (currentDrmType?.lowercase() == "clearkey"
            && !currentDrmLicenseKey.isNullOrEmpty()
            && isRawClearKey(currentDrmLicenseKey!!)
        ) {
            currentDrmLicenseKey!!.split(":")
        } else {
            null
        }
        val isClearKeyJsonBody = currentDrmType?.lowercase() == "clearkey"
            && !currentDrmLicenseKey.isNullOrEmpty()
            && rawClearKeyParts == null
            && isClearKeyJson(currentDrmLicenseKey!!)

        val drmSessionManager: DefaultDrmSessionManager? = when {
            rawClearKeyParts != null || isClearKeyJsonBody -> {
                val callback: MediaDrmCallback = if (rawClearKeyParts != null) {
                    Log.d(TAG, "Using local ClearKey callback (raw key detected)")
                    LocalClearKeyCallback(rawClearKeyParts[0], rawClearKeyParts[1])
                } else {
                    Log.d(TAG, "Using local ClearKey JSON callback (embedded JSON detected)")
                    LocalClearKeyJsonCallback(currentDrmLicenseKey!!)
                }
                DefaultDrmSessionManager.Builder()
                    .setUuidAndExoMediaDrmProvider(C.CLEARKEY_UUID, FrameworkMediaDrm.DEFAULT_PROVIDER)
                    .build(callback)
            }

            currentDrmType?.lowercase()?.let { it == "widevine" || it == "playready" } == true
                && !currentDrmLicenseUrl.isNullOrBlank() -> {
                val drmCallback = HttpMediaDrmCallback(
                    currentDrmLicenseUrl!!,
                    dataSourceFactory,
                )
                val isWidevine = currentDrmType!!.lowercase() == "widevine"
                val drmUuid = if (isWidevine) C.WIDEVINE_UUID else C.PLAYREADY_UUID

                val probe = if (isWidevine) probeWidevineCdm() else null
                lastWidevineSecurityLevel = probe?.securityLevel

                Log.d(TAG, "Built HttpMediaDrmCallback for $currentDrmType " +
                    "(license URL: $currentDrmLicenseUrl)")

                DefaultDrmSessionManager.Builder()
                    .setUuidAndExoMediaDrmProvider(
                        drmUuid,
                        { probe?.mediaDrm ?: FrameworkMediaDrm.DEFAULT_PROVIDER.acquireExoMediaDrm(drmUuid) },
                    )
                    .setMultiSession(true)
                    .setUseDrmSessionsForClearContent(
                        C.TRACK_TYPE_AUDIO,
                        C.TRACK_TYPE_VIDEO,
                    )
                    .apply {
                        if (!currentDrmHeaders.isNullOrEmpty()) {
                            setKeyRequestParameters(currentDrmHeaders!!)
                        }
                    }
                    .build(drmCallback)
            }

            else -> null
        }

        var mediaSourceFactory: MediaSource.Factory = DefaultMediaSourceFactory(dataSourceFactory)
            // Defensive retries on stream-load IO failures (timeouts, TLS,
            // HTTP status, parse) — 2 retries with a short delay. Playback
            // layer only; the M3U playlist path and its 884 rejection are
            // untouched (see IptvLoadErrorHandlingPolicy).
            .setLoadErrorHandlingPolicy(IptvLoadErrorHandlingPolicy())

        if (drmSessionManager != null) {
            mediaSourceFactory = mediaSourceFactory
                .setDrmSessionManagerProvider { drmSessionManager }
        }

        val clearKeyKidForPssh: String? = when {
            rawClearKeyParts != null -> rawClearKeyParts[0]
            isClearKeyJsonBody -> extractFirstClearKeyKid(currentDrmLicenseKey!!)
            else -> null
        }
        if (clearKeyKidForPssh != null && drmSessionManager != null) {
            val psshData = currentDrmPssh?.let { decodePssh(it) }
                ?: buildClearKeyPssh(clearKeyKidForPssh)
            Log.d(
                TAG,
                "ClearKey PSSH ready (${psshData.size} bytes)" +
                    if (currentDrmPssh != null) " from drmPssh" else " derived from keyId",
            )
            mediaSourceFactory = PsshInjectingMediaSourceFactory(mediaSourceFactory, psshData)
        }

        val audioAttrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        val renderersFactory = DefaultRenderersFactory(context)
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON)

        val trackSelector = DefaultTrackSelector(context).apply {
            setParameters(
                buildUponParameters()
                    .setAllowAudioMixedMimeTypeAdaptiveness(true)
                    .setAllowAudioMixedChannelCountAdaptiveness(true)
                    .setAllowAudioMixedDecoderSupportAdaptiveness(true)
                    .setAllowVideoMixedMimeTypeAdaptiveness(true)
                    .build(),
            )
        }

        val player = ExoPlayer.Builder(context)
            .setRenderersFactory(renderersFactory)
            .setTrackSelector(trackSelector)
            .setMediaSourceFactory(mediaSourceFactory)
            // handleAudioFocus=true: pause on calls/transient loss, resume on
            // gain — standard music-app behaviour for the system media UI.
            .setAudioAttributes(audioAttrs, true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        if (playerView != null) {
            // Mobile: render through PlayerView (owns surface + aspect frame),
            // which survives PiP enter/exit without black/mis-scale issues.
            playerView?.player = player
        } else {
            surfaceView?.let { player.setVideoSurfaceView(it) }
            textureView?.let { attachTextureView(player, it) }
        }

        player.addListener(aspectRatioListener)
        player.addListener(playerListener)
        player.addListener(subtitleListener)

        // MIME resolution order: HLS fallback (after a failed attempt) >
        // content sniff (first bytes — authoritative when the URL says
        // nothing) > URL detection (extension / output= query param).
        val resolvedMimeType = if (pendingHlsFallback) {
            "application/x-mpegURL"
        } else {
            sniffedMimeType ?: getStreamMimeType(currentUrl)
        }
        Log.d(TAG, "Resolved MIME: $resolvedMimeType " +
            "(sniffed=$sniffedMimeType, hlsFallback=$pendingHlsFallback)")
        val mediaItemBuilder = MediaItem.Builder()
            .setUri(Uri.parse(currentUrl))
            .setMimeType(resolvedMimeType)

        val drmType = currentDrmType
        val drmHeaders = currentDrmHeaders
        val effectiveDrmType = drmType?.lowercase()?.takeIf {
            it.isNotEmpty() && it != "fairplay"
        }
        if (effectiveDrmType != null && drmSessionManager == null) {
            val uuid = when (effectiveDrmType) {
                "widevine" -> C.WIDEVINE_UUID
                "playready" -> C.PLAYREADY_UUID
                "clearkey" -> C.CLEARKEY_UUID
                else -> {
                    Log.w(TAG, "Unknown DRM type '$drmType' — skipping DRM configuration")
                    null
                }
            }
            if (uuid != null) {
                if (!currentDrmLicenseUrl.isNullOrBlank()) {
                    val drmCfg = DrmConfiguration.Builder(uuid)
                        .setLicenseUri(currentDrmLicenseUrl)
                    if (!drmHeaders.isNullOrEmpty()) drmCfg.setLicenseRequestHeaders(drmHeaders)
                    Log.d(TAG, "DRM config (MediaItem): $effectiveDrmType, uuid=$uuid, " +
                        "licenseUri=$currentDrmLicenseUrl, headers=${drmHeaders?.keys}")
                    mediaItemBuilder.setDrmConfiguration(drmCfg.build())
                } else {
                    Log.w(TAG, "DRM type '$drmType' set but no license URL/key provided " +
                        "— skipping DRM configuration")
                }
            }
        }

        player.setMediaItem(mediaItemBuilder.build())
        if (savedPosition > 0) {
            player.seekTo(savedPosition)
        }
        player.prepare()
        // A seekTo()/play() issued while a content sniff was in flight is
        // replayed here (see pendingSeekMs / pendingPlayAfterBuild).
        pendingSeekMs?.let { player.seekTo(it); pendingSeekMs = null }
        if (currentAutoPlay || pendingPlayAfterBuild) player.playWhenReady = true
        pendingPlayAfterBuild = false

        exoPlayer = player
        applyPendingMetadata(player)
        PlayerRegistry.registerPlayer(player)
        Log.d(TAG, "ExoPlayer built and prepared")
    }

    private fun attachTextureView(player: ExoPlayer, tv: TextureView) {
        removeTextureViewListener(tv)

        if (tv.isAvailable) {
            val surface = Surface(tv.surfaceTexture)
            currentTextureSurface = surface
            player.setVideoSurface(surface)
        }

        val listener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(st: SurfaceTexture, w: Int, h: Int) {
                if (released) return
                releaseTextureSurface()
                val surface = Surface(st)
                currentTextureSurface = surface
                player.setVideoSurface(surface)
            }

            override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, w: Int, h: Int) {
                // The TextureView buffer was resized (PiP window shrink/grow,
                // rotation, etc.). Rebind a fresh Surface so the renderer
                // reconfigures to the new buffer dimensions. Without this the
                // renderer keeps pushing its previous fullscreen-sized frames
                // into the smaller buffer, which shows as black / zoomed /
                // cropped video until an unrelated event (e.g. dragging the
                // PiP window) forces a repaint.
                if (released) return
                releaseTextureSurface()
                val surface = Surface(st)
                currentTextureSurface = surface
                player.setVideoSurface(surface)
            }

            override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                releaseTextureSurface()
                player.setVideoSurface(null)
                return true
            }

            override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}
        }
        currentSurfaceTextureListener = listener
        tv.surfaceTextureListener = listener
    }

    private fun releaseTextureSurface() {
        currentTextureSurface?.let { surface ->
            try {
                surface.release()
            } catch (e: Exception) {
                Log.w(TAG, "Error releasing TextureView Surface: ${e.message}")
            }
        }
        currentTextureSurface = null
    }

    private fun removeTextureViewListener(tv: TextureView) {
        if (tv.surfaceTextureListener === currentSurfaceTextureListener) {
            tv.surfaceTextureListener = null
        }
        currentSurfaceTextureListener = null
    }

    private val aspectRatioListener = object : Player.Listener {
        override fun onVideoSizeChanged(videoSize: androidx.media3.common.VideoSize) {
            if (videoSize.width > 0 && videoSize.height > 0) {
                callbacks?.onVideoSizeChanged(
                    videoSize.width,
                    videoSize.height,
                    videoSize.pixelWidthHeightRatio.toFloat(),
                )
            }
        }
    }

    private val subtitleListener = object : Player.Listener {
        override fun onCues(cueGroup: CueGroup) {
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            when (state) {
                Player.STATE_READY -> {
                    pendingHlsFallback = false
                    callbacks?.onReady()
                    callbacks?.onBufferingChanged(false)
                }
                Player.STATE_BUFFERING -> {
                    callbacks?.onBufferingChanged(true)
                }
                Player.STATE_ENDED,
                Player.STATE_IDLE -> {}
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            callbacks?.onPlayingChanged(isPlaying)
        }

        override fun onPlayerError(error: PlaybackException) {
            Log.e(TAG, "Playback error: ${error.errorCodeName} (${error.errorCode}) " +
                "- ${error.message}")

            // HLS retry: the original trigger (IO_UNSPECIFIED only) could
            // never fire on the actual failure — a mis-detected MIME makes
            // the extractor fail with a PARSING error (3001/3003), not IO.
            // Retry as HLS on parsing errors too when the MIME is unknown
            // (or was forced to TS) and the URL looks like IPTV.
            val isParsingError =
                error.errorCode == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED ||
                    error.errorCode == PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED
            val isIoUnspecified =
                error.errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
            if (!pendingHlsFallback && (isIoUnspecified || isParsingError)) {
                val mimeType = getStreamMimeType(currentUrl)
                val looksLikeIptv = currentUrl.lowercase().let { url ->
                    url.contains("/live/") || url.contains("/stream/") ||
                        url.contains("/channel/") || url.contains("/hls/") ||
                        url.contains("get.php") || url.contains("m3u8")
                }
                // (a) unknown MIME + IPTV-looking URL, or (b) MIME was
                // forced to TS but the bytes fail to parse as TS (e.g. a
                // .ts / output=ts link serving an HLS manifest).
                if ((mimeType == null && looksLikeIptv) ||
                    (mimeType == "video/mp2t" && isParsingError)
                ) {
                    Log.w(TAG, "Unrecognized IPTV stream format " +
                        "(${error.errorCodeName}) — retrying with HLS fallback")
                    pendingHlsFallback = true
                    load(
                        currentUrl,
                        currentHeaders,
                        currentDrmType,
                        currentDrmLicenseUrl,
                        currentDrmLicenseKey,
                        currentDrmHeaders,
                        currentDrmPssh,
                        currentAutoPlay,
                    )
                    return
                }
            }
            pendingHlsFallback = false

            val levelSuffix = lastWidevineSecurityLevel?.let { " [device Widevine securityLevel=$it]" } ?: ""
            val message = when (error.errorCode) {
                PlaybackException.ERROR_CODE_DRM_SCHEME_UNSUPPORTED ->
                    "DRM_ERROR: DRM scheme not supported on this device (${error.errorCodeName})$levelSuffix"
                PlaybackException.ERROR_CODE_DRM_PROVISIONING_FAILED ->
                    "DRM_ERROR: Device provisioning failed — try clearing app data (${error.errorCodeName})$levelSuffix"
                PlaybackException.ERROR_CODE_DRM_CONTENT_ERROR ->
                    "DRM_ERROR: Stream is encrypted but no valid DRM session could be established (${error.errorCodeName})$levelSuffix"
                PlaybackException.ERROR_CODE_DRM_LICENSE_ACQUISITION_FAILED ->
                    "DRM_ERROR: License acquisition failed — check license server URL and network (${error.errorCodeName})$levelSuffix"
                PlaybackException.ERROR_CODE_DRM_DISALLOWED_OPERATION ->
                    "DRM_ERROR: Operation not permitted by the DRM license (${error.errorCodeName})$levelSuffix"
                PlaybackException.ERROR_CODE_DRM_SYSTEM_ERROR ->
                    "DRM_ERROR: DRM system error — device may not support the required security level (${error.errorCodeName})$levelSuffix"
                2006 ->
                    "DRM_ERROR: DRM session could not be opened (${error.errorCodeName})$levelSuffix"
                PlaybackException.ERROR_CODE_DRM_DEVICE_REVOKED ->
                    "DRM_ERROR: Device has been revoked by the DRM system (${error.errorCodeName})$levelSuffix"
                // Permanent diagnosis: the ExoPlayer code name rides in the
                // display message itself, so "Source error" is never bare
                // again (the structured envelope below carries it too).
                else -> "${error.message ?: "Unknown playback error"} " +
                    "[${error.errorCodeName} (${error.errorCode})]"
            }
            // Single emission call: the display message and the retry /
            // diagnostic logic above are untouched — the error is only
            // wrapped in a structured envelope (engine, ExoPlayer code /
            // codeName, MIME, position, stream type) so the JS reporter
            // can file it with full player context. TvPlayerView forwards
            // the string opaquely; JS parses it (see PlayerErrorEnvelope).
            callbacks?.onError(
                PlayerErrorEnvelope.encode(
                    message,
                    mapOf(
                        "engine" to "exoplayer",
                        "code" to error.errorCode,
                        "codeName" to error.errorCodeName,
                        "mime" to getStreamMimeType(currentUrl),
                        "positionMs" to getCurrentPosition(),
                        "durationMs" to getDuration(),
                        "isPlaying" to isPlaying(),
                        "streamType" to PlayerErrorEnvelope.streamTypeFromDuration(getDuration()),
                    ),
                ),
            )
        }

        override fun onTracksChanged(tracks: androidx.media3.common.Tracks) {
            val audioTracks = mutableListOf<Map<String, Any>>()
            val subtitleTracks = mutableListOf<Map<String, Any>>()

            tracks.groups.forEachIndexed { groupIdx, group ->
                when (group.type) {
                    C.TRACK_TYPE_AUDIO -> {
                        for (trackIdx in 0 until group.length) {
                            val format = group.getTrackFormat(trackIdx)
                            audioTracks.add(
                                mapOf(
                                    "groupIndex" to groupIdx,
                                    "trackIndex" to trackIdx,
                                    "id" to "audio_${groupIdx}_${trackIdx}",
                                    "label" to (format.label ?: format.language
                                        ?: "Track ${audioTracks.size + 1}"),
                                    "language" to (format.language ?: ""),
                                    "isSelected" to group.isTrackSelected(trackIdx),
                                ),
                            )
                        }
                    }
                    C.TRACK_TYPE_TEXT -> {
                        for (trackIdx in 0 until group.length) {
                            val format = group.getTrackFormat(trackIdx)
                            subtitleTracks.add(
                                mapOf(
                                    "groupIndex" to groupIdx,
                                    "trackIndex" to trackIdx,
                                    "id" to "sub_${groupIdx}_${trackIdx}",
                                    "label" to (format.label ?: format.language
                                        ?: "Subtitle ${subtitleTracks.size + 1}"),
                                    "language" to (format.language ?: ""),
                                    "isSelected" to group.isTrackSelected(trackIdx),
                                ),
                            )
                        }
                    }
                    else -> {}
                }
            }

            callbacks?.onTracksChanged(audioTracks, subtitleTracks)
        }
    }
}
