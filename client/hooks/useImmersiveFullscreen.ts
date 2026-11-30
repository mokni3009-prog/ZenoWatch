import { useCallback } from "react";
import { AppState, Platform, StatusBar } from "react-native";
import { useFocusEffect } from "@react-navigation/native";

// Force full screen (immersive sticky) for the full player screens.
//
// The player screens used to hide the navigation bar through
// expo-navigation-bar only once, on mount. If Android re-showed the system
// bars afterwards — app backgrounded and resumed, PiP round-trip, channel
// zap via navigation.replace(), a system dialog stealing window focus — the
// bars stayed visible until the screen was remounted. This hook re-applies
// the immersive state every time the player screen regains focus and every
// time the app becomes active again, and restores the bars when the player
// closes.
//
// What "immersive sticky" means here, in expo-navigation-bar terms (it drives
// WindowInsetsControllerCompat on the activity window — no native change
// needed, and nothing here touches the native player modules):
//   setVisibilityAsync("hidden")      → hide status + navigation bars
//   setBehaviorAsync("overlay-swipe") → BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE:
//     the bars only reappear transiently on an edge swipe and hide
//     themselves again, without resizing the app content.
// Orientation is deliberately NOT touched here — the app-level policy in
// App.tsx (and the in-player rotate button) owns orientation.

// expo-navigation-bar is an optional native dependency: load it lazily, the
// same way the player screens already did, so a missing/broken module can
// never crash the player.
let NavigationBarModule: any = null;
let navigationBarLoadAttempted = false;

function getNavigationBarModule(): any {
  if (Platform.OS !== "android") return null;
  if (!navigationBarLoadAttempted) {
    navigationBarLoadAttempted = true;
    try {
      NavigationBarModule = require("expo-navigation-bar");
    } catch (e) {
      console.log("Navigation bar module not available");
    }
  }
  return NavigationBarModule;
}

// Serialises every show/hide call, and stamps each one with a generation
// counter, so the async restore issued by an unmounting player screen can
// never land after a newer hide (or vice versa) and leave the bars in the
// wrong state — whichever call was issued last is the one that applies.
let pending: Promise<void> = Promise.resolve();
let generation = 0;

function enqueue(task: () => Promise<void>): Promise<void> {
  pending = pending.then(task, task);
  return pending;
}

export function enterImmersiveFullscreen(): Promise<void> {
  if (Platform.OS !== "android") return Promise.resolve();
  const gen = ++generation;
  // StatusBar is applied synchronously so there is no flash of the status
  // bar while the navigation-bar call awaits the native bridge.
  StatusBar.setHidden(true, "none");
  return enqueue(async () => {
    if (gen !== generation) return;
    const navBar = getNavigationBarModule();
    if (!navBar) return;
    try {
      await navBar.setVisibilityAsync("hidden");
      await navBar.setBehaviorAsync("overlay-swipe");
    } catch (e) {
      console.log("Navigation bar control not available");
    }
  });
}

export function exitImmersiveFullscreen(): Promise<void> {
  if (Platform.OS !== "android") return Promise.resolve();
  const gen = ++generation;
  StatusBar.setHidden(false, "none");
  return enqueue(async () => {
    if (gen !== generation) return;
    const navBar = getNavigationBarModule();
    if (!navBar) return;
    try {
      await navBar.setVisibilityAsync("visible");
    } catch (e) {
      console.log("Navigation bar control not available");
    }
  });
}

// Number of player screens currently holding immersive mode. The bars are
// only restored when the last one releases them, so a channel zap
// (navigation.replace mounts the new Player screen while the old one
// unmounts) never flashes the bars.
let activeScreens = 0;

/**
 * Enter immersive-sticky full screen while this screen is focused, and keep
 * re-applying it on every focus gain and every app resume until the screen
 * loses focus. Restores the navigation bar when the last immersive screen
 * goes away. Android only; on Android TV the calls run too but are
 * harmless (there is no navigation bar to hide).
 */
export function useImmersiveFullscreen(): void {
  useFocusEffect(
    useCallback(() => {
      activeScreens += 1;
      void enterImmersiveFullscreen();

      // Re-apply when the app comes back (background → foreground, PiP
      // round-trip): Android may reset the system-UI visibility while we
      // were away, and nothing else re-hides it.
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") {
          void enterImmersiveFullscreen();
        }
      });

      return () => {
        subscription.remove();
        activeScreens = Math.max(0, activeScreens - 1);
        if (activeScreens === 0) {
          void exitImmersiveFullscreen();
        }
      };
    }, []),
  );
}
