const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

/**
 * Changes of the phone's settings or hardware that reach Upriv as an update of the screen it
 * shows. Android starts the screen over for one its manifest does not list, which takes the files
 * not saved yet and the windows open with it. Expo's template lists the keyboard, the screen's
 * size, and the light or dark mode.
 */
const KEPT = [
  "colorMode",
  "density",
  "fontScale",
  "fontWeightAdjustment",
  "layoutDirection",
  "locale",
  "navigation",
  "touchscreen",
];

module.exports = function withActivityConfigChanges(config) {
  return withAndroidManifest(config, (next) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(next.modResults);
    const listed = (activity.$["android:configChanges"] ?? "").split("|").filter(Boolean);
    activity.$["android:configChanges"] = [...new Set([...listed, ...KEPT])].join("|");
    return next;
  });
};
