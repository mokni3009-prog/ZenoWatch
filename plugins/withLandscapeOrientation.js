const {
  withAndroidManifest,
  AndroidConfig,
} = require("expo/config-plugins");

// App-wide forced landscape (coach decision): the whole app always runs in
// landscape, on every screen.
//
// app.json `"orientation": "landscape"` would normally make prebuild write
// `android:screenOrientation="landscape"` on MainActivity (via
// @expo/config-plugins' withOrientation). But the
// @react-native-tvos/config-tv plugin's withTVAndroidManifest unconditionally
// deletes `android:screenOrientation` from the manifest (it assumes a TV app
// must not lock orientation), so the attribute never survives prebuild.
//
// This plugin is listed BEFORE @react-native-tvos/config-tv in app.json,
// on purpose: @expo/config-plugins' withMod chains run in REVERSE
// registration order, and the default plugins (withOrientation) register
// after the user plugins — so the execution order is withOrientation,
// then this plugin, then withTV's deletion LAST. Listing this plugin
// before withTV makes it execute after the deletion and re-assert the
// landscape attribute. Do NOT move it after withTV without re-running
// `npx expo prebuild --platform android` and checking
// `android:screenOrientation` in the generated AndroidManifest.xml.
//
// It is the native/manifest layer of the policy; the runtime lock in
// client/hooks/useGlobalDisplayPolicy.ts is the second layer and applies
// regardless of what the manifest says.

function withLandscapeOrientation(config) {
  config = withAndroidManifest(config, (config) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(
      config.modResults,
    );
    mainActivity.$["android:screenOrientation"] = "landscape";
    return config;
  });

  return config;
}

module.exports = withLandscapeOrientation;
