# Changelog

All notable changes to Zeno Watch are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning: [SemVer](https://semver.org/).

---

## [1.0.2] — 2026-11-30

### Fixed
- **«Add Playlist» screen was blank** — opening Settings → Add Playlist (or the home «Change Playlist» tile) showed only the title and the X button, the rest of the screen black, with no error and no crash report. Root cause: the Setup screen was the only screen in the app using `presentation: "modal"`, which react-native-screens 4.16 implements on Android as a bottom-sheet dialog (`BottomSheetDialogFragment`, fit-to-contents measurement). That sheet path broke when v1.0.1 forced the whole app to landscape + immersive fullscreen: the dialog measured the screen's scrollable form at zero height, so only the intrinsically-sized header painted and the rest showed the dialog window's black background. The JS screen itself was correct (same code as Prysm; layout reproduction shows the form visible). Fix: Setup is now a normal push screen (`presentation` removed, default card) — the same presentation every other working screen uses — keeping the `slide_from_bottom` animation, so it still slides up from the bottom. No UI element added, no feature added, no other screen touched.
- **Error-report sending path verified, no fix needed** — the reporter is installed first at startup, queues durably to files, and POSTs to the shared Zeno crash-reporter worker; the worker was probed live (400 `message required` on an empty payload, 403 on a keyless count read — the route is live and the Zeno Watch payload shape is accepted). Zero reports had arrived because the blank screen throws no error (a silent layout bug produces nothing to report), not because sending is broken.

## [1.0.1] — 2026-11-30

### Added
- **Crash and error reporting to the Zeno server** — crashes (JVM uncaught + JS + React) and playback errors are sent to the family crash reporter, with a durable local file queue (no report is ever lost), a global error catcher running from app launch to close, and per-feature reports (`zenowatch-<area>-<action>`) covering playlists, profiles, playback, search, favorites, settings, in-app update, storage, and navigation. Every report carries timestamp, session id, feature tag, error details, and player info where applicable. Strict privacy scrubbing before saving and before sending — no user data ever leaves the device in a report.
- **New home screen** — dark navy menu with the neon gold→cyan «Zeno Watch» logo, big Live tile, Movies / Series / Account / Change Playlist / Settings / Reload / EXIT, playlist expiry line, and a dynamic version number. Replaces the previous home screen.
- **ExoPlayer fixes for «Source error»** — full-URL MIME detection (`output=m3u8` → HLS, `output=ts` → TS, `get.php` as IPTV signal), content sniffing before building (HLS `#EXTM3U` vs TS sync byte), HLS retry widened to parse errors (3001/3003), Chrome 124 User-Agent with the channel UA as an extra header only, read timeout 15s → 30s, and a retry policy for IO errors. The error message now always carries `[errorCodeName (errorCode)]`.

### Changed
- **Whole app is now force landscape + force full screen** — every screen runs in landscape with immersive fullscreen (system bars hidden), enforced at the manifest, at runtime startup, and on navigation changes. The player rotate button was removed (its only function was portrait).

## [1.0.0] — 2026-11-30

### Added
- **Zeno Watch v1.0.0** — first release under the new name, based on
  Prysm 1.5.1 (`dereferencex/prysm`, MIT license, source acknowledged).
- **In-app self-updater and crash reporting** — carried over from Prysm,
  now under the Zeno Watch name and storage keys.

### Removed
- **Xtream Codes login** — removed entirely (no Xtream in Zeno Watch).
- **EPG / XMLTV program guide** — removed entirely (no EPG download or
  display in Zeno Watch).
- **Stalker** — not present in the Prysm 1.5.1 source; nothing to remove.

### Changed
- Application identity: name `Zeno Watch`, package `com.zenowatch.app`,
  scheme `zenowatch`, storage keys `zenowatch_*`.
- Version reset to 1.0.0 (versionCode 1) for the new application.

---

## [1.5.1] — 2026-11-28

### Added
- **Xtream Codes login** — add playlists with server URL, username and password,
  then load live channels through the provider API. Thanks to
  [@pgfsim](https://github.com/pgfsim) for the contribution.
- **Responsive shared screens on TV** — adapt setup, network stream and logs
  screens for TV layouts and remote navigation.

### Changed
- Improved performance and focus handling across TV Home, Live TV, channels,
  favorites, search and the program guide.
- Repeated D-pad navigation is throttled to keep focus aligned with TV lists.
- Android release builds now use SDK 36, Build Tools 36.0.0 and NDK
  27.1.12297006.

### Fixed
- Corrected Android video resize modes and picture-in-picture sizing.
- Prevented playlist import crashes on empty responses and duplicate Xtream
  API requests.
- Made update release notes scroll on touch screens and TV remotes.
- Disabled Android app-data backup to avoid restoring stale state on reinstall.

---

## [1.5.0] — 2026-10-15

### Added
- **Android TV 3-column interface** — home, channels, favorites, search and Live TV
  layouts with a live *Now Showing* panel and a persistent top navigation bar.
- **TV remote UX overhaul** — flat square focus indicators with a traveling solid
  fill, correct D-pad focus routing between control rows, and focus restoration
  when panels open and close.
- **Home tab on launch** — TV now opens on the Home screen instead of the last tab.
- **EPG / XMLTV program guide** — auto-detected from M3U (`tvg-id`, `x-tvg-url`),
  with a full guide view (grid on TV, list on mobile), *Now / Next* badges on
  channel cards, and *Now / Next* inside the player. On by default.
- **Material You dynamic color** — wallpaper-synthesized palettes on Android 12+
  via a new native module, plus a **manual seed color** picker and a true
  **Pitch Black** AMOLED theme.
- **System media controls** — play/pause, skip and metadata exposed through the
  Android media session for all playback.
- **In-app log viewer** — live native logcat, native crash traces, and copy /
  share / export, backed by `logcat-reader` and `crash-handler` modules.
- **Manual rotate control in the player** — toggle the screen between landscape
  and portrait without relying on system auto-rotate.
- **KODIPROP / EXTHTTP parsing** — `#KODIPROP stream_headers` and `#EXTHTTP`
  header blocks are now honoured when building stream requests.
- **x86 and x86_64 release APKs** — CI now publishes per-ABI builds for
  `arm64-v8a`, `armeabi-v7a`, `x86` and `x86_64`, plus a universal APK.

### Changed
- **Orientation policy** — non-player screens are portrait-locked, player screens
  rotate freely, and backing out of a landscape video restores portrait.
- **Seed color menu** on TV is now a compact 4-column swatch grid instead of a
  long vertical list.
- **Playlist import** on TV got larger inputs with visible D-pad focus rings, a
  preferred focus on *Choose File*, and scaled-up buttons and dialogs.
- TV typography now binds Rubik weight-specific families; palette is theme-aware
  with pitch-black dynamic accents.
- Expo packages bumped to the SDK 54 expected patch versions.

---

## [1.4.2] — 2026-07-02

- F-Droid build gating (`ZENO_WATCH_FDROID`) and `app.config.js` resolution fix.
- HLS AES-128 DRM fix.
- Added `android.versionCode` (F-Droid requires a real integer).
- Settings now reads the app version dynamically via `expo-application`.

---

## [1.4.1] / [1.4.0]

- Playlist management: multiple saved playlists, edit, delete, auto-refresh.
- Network stream player with custom headers, User-Agent presets and DRM config.
- In-app APK updater.

---

## [1.3.x] and earlier

- Initial public releases: M3U loading from URL/file, categories, search,
  favorites, adaptive streaming (HLS/DASH/MSS), quality selection, and the
  Android TV remote experience.

[1.5.1]: https://github.com/mokni3009-prog/ZenoWatch/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/mokni3009-prog/ZenoWatch/compare/v1.4.2...v1.5.0
[1.4.2]: https://github.com/mokni3009-prog/ZenoWatch/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/mokni3009-prog/ZenoWatch/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/mokni3009-prog/ZenoWatch/compare/v1.3.1...v1.4.0
