import React, { useCallback, useEffect } from "react";
import { StyleSheet, View, ActivityIndicator } from "react-native";
import {
  NavigationContainer,
  DarkTheme,
  DefaultTheme,
  LinkingOptions,
  useNavigationContainerRef,
} from "@react-navigation/native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as SplashScreen from "expo-splash-screen";
import {
  useFonts,
  Rubik_400Regular,
  Rubik_500Medium,
  Rubik_600SemiBold,
  Rubik_700Bold,
} from "@expo-google-fonts/rubik";

import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/query-client";

import RootStackNavigator from "@/navigation/RootStackNavigator";
import { PlaylistProvider } from "@/context/PlaylistContext";
import { ThemeProvider, useThemeContext } from "@/context/ThemeContext";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { LogCapture } from "@/components/LogCapture";
import { reportCrash } from "@/lib/errorReporter";
import { Colors } from "@/constants/theme";
import {
  initGlobalDisplayPolicy,
  reapplyGlobalFullscreen,
} from "@/hooks/useGlobalDisplayPolicy";
import { RootStackParamList } from "@/navigation/RootStackNavigator";

// Deep link config — handles zenowatch://play?channelId=<id> from the
// Android TV launcher home row tiles.
const linking: LinkingOptions<RootStackParamList> = {
  prefixes: ["zenowatch://"],
  config: {
    screens: {
      Main: {
        // zenowatch://favourites → open channels tab
        path: "favourites",
      },
      Player: {
        // zenowatch://play?channelId=<id> → open player
        path: "play",
        parse: {
          channelId: (id: string) => id,
        },
      },
    },
  },
};

SplashScreen.preventAutoHideAsync();

function AppContent() {
  const { isDark, theme } = useThemeContext();
  const navigationRef = useNavigationContainerRef<RootStackParamList>();

  // Global display policy (coach decision): the whole app is forced
  // landscape + forced immersive full screen on every screen — see
  // useGlobalDisplayPolicy.ts. The policy is started in App (before the
  // first screen mounts); a navigation state change only re-hides the
  // system bars, it never re-locks orientation, so the player hook's and
  // the main UI's own locks are never fought.
  const handleNavigationStateChange = useCallback(() => {
    reapplyGlobalFullscreen();
  }, []);

  const navigationTheme = isDark
    ? {
        ...DarkTheme,
        colors: {
          ...DarkTheme.colors,
          background: theme.backgroundRoot,
          card: theme.backgroundDefault,
          primary: theme.primary,
          text: theme.text,
          border: theme.backgroundSecondary,
        },
      }
    : {
        ...DefaultTheme,
        colors: {
          ...DefaultTheme.colors,
          background: theme.backgroundRoot,
          card: theme.backgroundDefault,
          primary: theme.primary,
          text: theme.text,
          border: theme.backgroundSecondary,
        },
      };

  return (
    <GestureHandlerRootView
      style={[styles.root, { backgroundColor: theme.backgroundRoot }]}
    >
      <KeyboardProvider>
        <PlaylistProvider>
          <NavigationContainer
            ref={navigationRef}
            theme={navigationTheme}
            linking={linking}
            onStateChange={handleNavigationStateChange}
          >
            <RootStackNavigator />
          </NavigationContainer>
        </PlaylistProvider>
        <StatusBar style={isDark ? "light" : "dark"} hidden />
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    Rubik_400Regular,
    Rubik_500Medium,
    Rubik_600SemiBold,
    Rubik_700Bold,
  });

  // App-wide forced landscape + immersive full screen, from the very first
  // render — before fonts load and before the first screen (Setup included)
  // appears. See useGlobalDisplayPolicy.ts.
  useEffect(() => {
    initGlobalDisplayPolicy();
  }, []);

  useEffect(() => {
    if (fontsLoaded || fontError) {
      SplashScreen.hideAsync();
    }
  }, [fontsLoaded, fontError]);

  if (!fontsLoaded && !fontError) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={Colors.dark.primary} />
      </View>
    );
  }

  return (
    <ErrorBoundary
      onError={(error, componentStack) =>
        // Render error caught by the boundary (does not reach the
        // global handler): file it as a crash report, source "react".
        // No UI change — the fallback screen is untouched.
        reportCrash({
          message: `${error?.name ?? "Error"}: ${error?.message ?? ""}`,
          stacktrace: `${error?.stack ?? ""}\nComponent stack:${componentStack}`,
          source: "react",
        })
      }
    >
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider>
          <ThemeProvider>
            <LogCapture />
            <AppContent />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: Colors.dark.backgroundRoot,
    justifyContent: "center",
    alignItems: "center",
  },
});
