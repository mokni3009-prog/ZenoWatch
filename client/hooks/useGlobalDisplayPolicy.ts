// App-wide display policy (coach decision): the whole app — every screen,
// including first-run Setup — always runs in forced landscape and forced
// full screen (immersive sticky), with no portrait or non-fullscreen screen
// anywhere. This module is the single place that policy lives; screens must
// not set their own orientation or show the system bars.
//
// How it is enforced, in layers (each layer alone would leave a hole):
//
//  1. Native manifest — app.json `"orientation": "landscape"`. At prebuild,
//     @expo/config-plugins' withOrientation writes
//     `android:screenOrientation="landscape"` on MainActivity, so the app
//     starts landscape before any JS runs. (The expo-screen-orientation
//     plugin's `initialOrientation: "LANDSCAPE"` does the same for iOS.)
//  2. Runtime lock — ScreenOrientation.lockAsync(LANDSCAPE) at startup and
//     on every app resume. The JS-side lock, so nothing at runtime can
//     leave the app in another orientation.
//  3. Immersive full screen — enterImmersiveFullscreen() (imported from the
//     player hook module, NOT modified here) at startup, on every app
//     resume, and on every navigation state change. It hides the status
//     bar (synchronously, so there is no flash) and the navigation bar
//     with `overlay-swipe` behaviour, so an edge swipe only shows the bars
//     transiently.
//
// When it is (re-)applied:
//  - initGlobalDisplayPolicy() — once, from App's mount effect, i.e. before
//    fonts load and before the first screen (Setup included) appears.
//  - AppState "active" — Android may reset system-UI visibility while the
//    app is backgrounded; resume re-asserts both the landscape lock and
//    immersive mode.
//  - Navigation state change — reapplyGlobalFullscreen() re-hides the bars
//    after every route change. Orientation is deliberately NOT re-locked
//    here: the startup lock persists across navigation, and re-locking on
//    every state change would fight the player/main-UI locks for no gain.
//
// Coexistence (no fighting):
//  - The player screens' useImmersiveFullscreen hook and the main UI's own
//    landscape lock assert exactly the SAME state this policy asserts, so
//    re-applying here never contradicts them.
//  - The one race: the player hook's cleanup calls exitImmersiveFullscreen()
//    when the last player screen unmounts, which would briefly re-show the
//    bars on the screen underneath. reapplyGlobalFullscreen() therefore
//    issues an immediate hide AND a deferred hide 150ms later. Both go
//    through the same serialized queue / generation counter in
//    useImmersiveFullscreen.ts, where the last-issued call wins — so the
//    deferred hide lands after any unmount cleanup and the bars stay hidden.

import { AppState } from "react-native";
import * as ScreenOrientation from "expo-screen-orientation";

import { enterImmersiveFullscreen } from "@/hooks/useImmersiveFullscreen";

let listenerRegistered = false;
let deferredTimer: ReturnType<typeof setTimeout> | undefined;

async function lockLandscape(): Promise<void> {
  try {
    await ScreenOrientation.lockAsync(
      ScreenOrientation.OrientationLock.LANDSCAPE,
    );
  } catch (error) {
    console.log("Orientation lock not supported:", error);
  }
}

/** Lock landscape + enter immersive full screen (startup / resume). */
export function applyGlobalDisplayPolicy(): void {
  void lockLandscape();
  void enterImmersiveFullscreen();
}

/**
 * Re-hide the system bars after a navigation state change. Orientation is
 * not touched here — the startup lock already covers it.
 */
export function reapplyGlobalFullscreen(): void {
  void enterImmersiveFullscreen();
  // Deferred re-apply: wins the race against a player screen's unmount
  // cleanup (exitImmersiveFullscreen), which can be issued after the
  // navigation state change fires.
  if (deferredTimer !== undefined) {
    clearTimeout(deferredTimer);
  }
  deferredTimer = setTimeout(() => {
    deferredTimer = undefined;
    void enterImmersiveFullscreen();
  }, 150);
}

/**
 * Start the global policy. Idempotent — safe to call from an effect that
 * may run twice (StrictMode). The AppState listener lives for the app's
 * lifetime and re-asserts the policy on every foreground return.
 */
export function initGlobalDisplayPolicy(): void {
  applyGlobalDisplayPolicy();
  if (listenerRegistered) {
    return;
  }
  listenerRegistered = true;
  AppState.addEventListener("change", (state) => {
    if (state === "active") {
      applyGlobalDisplayPolicy();
    }
  });
}
