const { withAppBuildGradle } = require("expo/config-plugins");

/** Holds the release key; applied before the `android` block, which signs releases with it. */
const APPLY_RELEASE_SIGNING = 'apply from: new File(rootDir, "../plugins/release-signing.gradle")';
const ANDROID_BLOCK = /^android \{$/m;
/** The template's release build type: its comment about the debug key, then that key. */
const RELEASE_ON_DEBUG_KEY =
  /^(\s*release \{\n)(?:\s*\/\/.*\n)*(\s*)signingConfig signingConfigs\.debug$/m;
const RELEASE_ON_RELEASE_KEY = /^\s*release \{\n\s*signingConfig signingConfigs\.release$/m;

/**
 * Signs release builds with the Upriv release key (`release-signing.gradle`) in place of the
 * template's debug key, which every React Native project shares. Prebuild stops when
 * `app/build.gradle` no longer has the shape this expects, so a release never falls back to the
 * debug key.
 */
module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (next) => {
    let gradle = next.modResults.contents;
    if (!gradle.includes(APPLY_RELEASE_SIGNING)) {
      if (!ANDROID_BLOCK.test(gradle)) {
        throw new Error("withReleaseSigning: app/build.gradle has no `android {` block");
      }
      gradle = gradle.replace(ANDROID_BLOCK, `${APPLY_RELEASE_SIGNING}\n\nandroid {`);
    }
    gradle = gradle.replace(RELEASE_ON_DEBUG_KEY, "$1$2signingConfig signingConfigs.release");
    if (!RELEASE_ON_RELEASE_KEY.test(gradle)) {
      throw new Error(
        "withReleaseSigning: the release build type of app/build.gradle does not start with its signingConfig",
      );
    }
    next.modResults.contents = gradle;
    return next;
  });
};
