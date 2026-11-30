import React, { useCallback, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { NativeStackNavigationProp } from "@react-navigation/native-stack";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as ScreenOrientation from "expo-screen-orientation";
import Svg, {
  Defs,
  LinearGradient,
  Rect,
  Stop,
  Text as SvgText,
} from "react-native-svg";

import { TVFocusablePressable } from "@/components/TVFocusablePressable";
import { usePlaylist } from "@/context/PlaylistContext";
import { useImmersiveFullscreen } from "@/hooks/useImmersiveFullscreen";
import { RootStackParamList } from "@/navigation/RootStackNavigator";
import { TvTabName } from "./TvTopNav";

// ---------------------------------------------------------------------------
// Zeno Watch home menu (v1.0.1) — reproduces the reference mockup:
// dark navy background, gold→cyan gradient logo and tile borders, big Live
// tile on the left, Movies / Series / Account / Change Playlist in the
// middle, Settings / Reload / EXIT on the right, playlist expiry top-right
// and the app version bottom-right. No logo image is used — the logo is
// text (a gradient SVG "Z" + gradient "Zeno Watch" letters).
// ---------------------------------------------------------------------------

const NAVY_BG = "#080E2B";
const PANEL_BG = "#0E1538";
const PANEL_BG_FOCUSED = "#1A2360";
const GOLD = "#FFD76A";
const GOLD_LIGHT = "#FFE9A8";
const CYAN = "#4DD0E1";
const CYAN_LIGHT = "#8FE9F2";
const ICON_COLOR = "#FFE9A8";
const LABEL_COLOR = "#FFFFFF";
const MUTED_TEXT = "#EDF2FA";

// "Zeno Watch" letters coloured along the gold→cyan gradient.
const LOGO_LETTERS: { char: string; color: string }[] = [
  { char: "Z", color: "#FFD76A" },
  { char: "e", color: "#EBD677" },
  { char: "n", color: "#D7D584" },
  { char: "o", color: "#C4D592" },
  { char: " ", color: "#B0D49F" },
  { char: "W", color: "#9CD3AC" },
  { char: "a", color: "#88D2B9" },
  { char: "t", color: "#75D2C7" },
  { char: "c", color: "#61D1D4" },
  { char: "h", color: "#4DD0E1" },
];

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;

interface TvHomeScreenProps {
  onNavigateTab: (tab: TvTabName) => void;
}

export function TvHomeScreen({ onNavigateTab }: TvHomeScreenProps) {
  const navigation = useNavigation<NavigationProp>();
  const { refreshPlaylist, isLoadingPlaylist } = usePlaylist();

  // Dynamic app version — never hardcoded (same source SettingsScreen uses).
  const appVersion =
    Application.nativeApplicationVersion ||
    Constants.expoConfig?.version ||
    "1.0.0";

  // Full screen (immersive sticky) while this menu is focused; re-applied
  // on every focus gain and app resume, restored when the menu is left.
  useImmersiveFullscreen();

  // Force landscape + keep re-asserting it while the menu is focused.
  // A short deferred re-lock wins the race if the app-level policy
  // re-applies a different lock when returning from the player. The cleanup
  // deliberately does NOT unlock or restore another orientation: whatever
  // screen comes next (the player included) owns orientation from here.
  // (The app-wide landscape policy lives in App.tsx — this local lock is
  // intentionally redundant with it, so the menu stays landscape even
  // without the global policy.)
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      let relockTimer: ReturnType<typeof setTimeout> | undefined;

      const lockLandscape = async () => {
        try {
          await ScreenOrientation.lockAsync(
            ScreenOrientation.OrientationLock.LANDSCAPE,
          );
        } catch (error) {
          console.log("Landscape lock not supported:", error);
        }
      };

      void lockLandscape();
      relockTimer = setTimeout(() => {
        if (!cancelled) void lockLandscape();
      }, 350);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active" && !cancelled) void lockLandscape();
      });

      return () => {
        cancelled = true;
        if (relockTimer) clearTimeout(relockTimer);
        subscription.remove();
      };
    }, []),
  );

  const handleReload = useCallback(() => {
    void refreshPlaylist();
  }, [refreshPlaylist]);

  const handleExit = useCallback(() => {
    // No in-app exit screen exists; this is the platform-standard exit.
    BackHandler.exitApp();
  }, []);

  return (
    <View style={styles.root}>
      {/* Playlist expiry — the app stores no expiry data, so show the
          mockup's "unlimited" line. */}
      <Text style={styles.expiryText}>
        Current playlist expires: unlimited
      </Text>

      {/* Text logo: gradient SVG "Z" + gradient "Zeno Watch" letters. */}
      <View style={styles.logoRow}>
        <Svg width={84} height={100} viewBox="0 0 84 100">
          <Defs>
            <LinearGradient
              id="zenoWatchLogoZ"
              x1="0"
              y1="0"
              x2="1"
              y2="1"
            >
              <Stop offset="0" stopColor={GOLD} />
              <Stop offset="1" stopColor={CYAN} />
            </LinearGradient>
          </Defs>
          <SvgText
            x={42}
            y={86}
            fontSize={92}
            fontFamily="Rubik_700Bold"
            textAnchor="middle"
            fill="url(#zenoWatchLogoZ)"
          >
            Z
          </SvgText>
        </Svg>
        <Text style={styles.logoText}>
          {LOGO_LETTERS.map((letter, index) => (
            <Text key={index} style={{ color: letter.color }}>
              {letter.char}
            </Text>
          ))}
        </Text>
      </View>

      {/* Menu grid — Live spans both rows on the left, exactly as in the
          mockup; the middle columns hold Movies/Series over Account/Change
          Playlist; the right column holds Settings/Reload/EXIT. */}
      <View style={styles.grid}>
        <MenuTile
          label="Live"
          gradId="tileGradLive"
          layout="live"
          onPress={() => onNavigateTab("Live TV")}
          hasTVPreferredFocus
        >
          <View style={styles.liveIconBox}>
            <Ionicons name="tv" size={128} color={ICON_COLOR} />
            <View style={styles.livePlayOverlay} pointerEvents="none">
              <Ionicons name="play" size={44} color={ICON_COLOR} />
            </View>
          </View>
        </MenuTile>

        <View style={styles.column}>
          <MenuTile
            label="Movies"
            gradId="tileGradMovies"
            layout="square"
            onPress={() => onNavigateTab("Movies")}
          >
            <Ionicons
              name="play-circle-outline"
              size={76}
              color={ICON_COLOR}
            />
          </MenuTile>
          <MenuTile
            label="Account"
            gradId="tileGradAccount"
            layout="square"
            onPress={() => onNavigateTab("Settings")}
          >
            <Ionicons name="people-outline" size={76} color={ICON_COLOR} />
          </MenuTile>
        </View>

        <View style={styles.column}>
          <MenuTile
            label="Series"
            gradId="tileGradSeries"
            layout="square"
            onPress={() => onNavigateTab("Series")}
          >
            <Ionicons name="film-outline" size={76} color={ICON_COLOR} />
          </MenuTile>
          <MenuTile
            label="Change Playlist"
            gradId="tileGradChangePlaylist"
            layout="square"
            onPress={() => navigation.navigate("Setup", { fromSettings: true })}
          >
            <View style={styles.changePlaylistIconBox}>
              <Ionicons
                name="people-outline"
                size={72}
                color={ICON_COLOR}
              />
              <Ionicons
                name="swap-horizontal-outline"
                size={28}
                color={ICON_COLOR}
                style={styles.changePlaylistSwapIcon}
              />
            </View>
          </MenuTile>
        </View>

        <View style={styles.column}>
          <MenuTile
            label="Settings"
            gradId="tileGradSettings"
            layout="row"
            onPress={() => onNavigateTab("Settings")}
          >
            <Ionicons name="settings-outline" size={38} color={ICON_COLOR} />
          </MenuTile>
          <MenuTile
            label="Reload"
            gradId="tileGradReload"
            layout="row"
            onPress={handleReload}
            disabled={isLoadingPlaylist}
          >
            {isLoadingPlaylist ? (
              <ActivityIndicator size="large" color={GOLD} />
            ) : (
              <Ionicons name="refresh-outline" size={38} color={ICON_COLOR} />
            )}
          </MenuTile>
          <MenuTile
            label="EXIT"
            gradId="tileGradExit"
            layout="row"
            onPress={handleExit}
          >
            <Ionicons name="exit-outline" size={38} color={ICON_COLOR} />
          </MenuTile>
        </View>
      </View>

      <Text style={styles.versionText}>v{appVersion}</Text>
    </View>
  );
}

type TileLayout = "live" | "square" | "row";

function MenuTile({
  label,
  gradId,
  layout,
  onPress,
  hasTVPreferredFocus,
  disabled,
  children,
}: {
  label: string;
  gradId: string;
  layout: TileLayout;
  onPress: () => void;
  hasTVPreferredFocus?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const [focused, setFocused] = useState(false);

  return (
    <TVFocusablePressable
      onPress={onPress}
      hasTVPreferredFocus={hasTVPreferredFocus}
      disabled={disabled}
      accessibilityLabel={label}
      accessibilityRole="button"
      onFocusChange={setFocused}
      baseStyle={[
        styles.tile,
        layout === "live" && styles.liveTile,
        layout === "row" && styles.rowTile,
        disabled && styles.tileDisabled,
      ]}
      focusedStyle={styles.tileFocused}
    >
      {/* Gradient border (gold→cyan) drawn as an SVG rounded rect — React
          Native borders cannot be gradients. Brightens while focused. */}
      <Svg style={styles.tileBorderSvg}>
        <Defs>
          <LinearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
            <Stop offset="0" stopColor={focused ? GOLD_LIGHT : GOLD} />
            <Stop offset="1" stopColor={focused ? CYAN_LIGHT : CYAN} />
          </LinearGradient>
        </Defs>
        <Rect
          x={0}
          y={0}
          width="100%"
          height="100%"
          rx={18}
          fill="none"
          stroke={`url(#${gradId})`}
          strokeWidth={focused ? 5 : 4}
        />
      </Svg>
      <View
        style={[
          styles.tileContent,
          layout === "row" && styles.rowTileContent,
        ]}
      >
        {children}
        <Text
          style={[styles.tileLabel, layout === "live" && styles.liveLabel]}
        >
          {label}
        </Text>
      </View>
    </TVFocusablePressable>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: NAVY_BG,
    paddingHorizontal: 56,
    paddingTop: 20,
    paddingBottom: 20,
  },
  expiryText: {
    alignSelf: "flex-end",
    color: MUTED_TEXT,
    fontSize: 20,
    fontFamily: "Rubik_400Regular",
  },
  logoRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  logoText: {
    fontSize: 52,
    fontFamily: "Rubik_700Bold",
    letterSpacing: 0.5,
  },
  grid: {
    flex: 1,
    flexDirection: "row",
    gap: 16,
    marginTop: 18,
  },
  column: {
    flex: 1,
    gap: 16,
  },
  tile: {
    flex: 1,
    backgroundColor: PANEL_BG,
    borderRadius: 18,
    overflow: "hidden",
  },
  liveTile: {
    flex: 1.5,
    shadowColor: GOLD,
    shadowOpacity: 0.45,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 0 },
    elevation: 8,
  },
  rowTile: {
    flex: 1,
  },
  tileDisabled: {
    opacity: 0.6,
  },
  tileFocused: {
    backgroundColor: PANEL_BG_FOCUSED,
    transform: [{ scale: 1.03 }],
    shadowColor: GOLD,
    shadowOpacity: 0.7,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 0 },
    elevation: 12,
  },
  tileBorderSvg: {
    position: "absolute",
    top: 1,
    left: 1,
    right: 1,
    bottom: 1,
  },
  tileContent: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 14,
    padding: 12,
  },
  rowTileContent: {
    flexDirection: "row",
    justifyContent: "flex-start",
    gap: 20,
    paddingHorizontal: 26,
  },
  tileLabel: {
    color: LABEL_COLOR,
    fontSize: 24,
    fontFamily: "Rubik_500Medium",
    textAlign: "center",
  },
  liveLabel: {
    fontSize: 32,
  },
  liveIconBox: {
    width: 160,
    height: 140,
    alignItems: "center",
    justifyContent: "center",
  },
  livePlayOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  changePlaylistIconBox: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  changePlaylistSwapIcon: {
    position: "absolute",
    top: -6,
    right: -14,
  },
  versionText: {
    alignSelf: "flex-end",
    color: MUTED_TEXT,
    fontSize: 20,
    fontFamily: "Rubik_400Regular",
    marginTop: 14,
  },
});
