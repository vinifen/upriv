const { withGradleProperties } = require("expo/config-plugins");

/** What the generated project builds for, in its `gradle.properties`. */
const PROPERTIES = {
  /** Android 9, the oldest Upriv installs on. */
  "android.minSdkVersion": "28",
  /**
   * The architectures `scripts/build-android-ffi.sh` builds `libupriv_ffi.so` for.
   * The app cannot run on any other, so an APK carries no libraries for one.
   */
  reactNativeArchitectures: "armeabi-v7a,arm64-v8a,x86_64",
};

module.exports = function withAndroidGradleProperties(config) {
  return withGradleProperties(config, (next) => {
    next.modResults = next.modResults.filter(
      (item) => item.type !== "property" || !(item.key in PROPERTIES),
    );
    for (const [key, value] of Object.entries(PROPERTIES)) {
      next.modResults.push({ type: "property", key, value });
    }
    return next;
  });
};
