const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

/**
 * The manifest of the release source set. Gradle merges it into release builds only, where it
 * removes the INTERNET permission that the React Native template and its libraries declare.
 * Upriv makes no network request, and without the permission Android refuses one from any code
 * in the APK. Debug builds keep it: the development client loads its JavaScript from Metro.
 */
const RELEASE_MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">

    <uses-permission android:name="android.permission.INTERNET" tools:node="remove"/>
</manifest>
`;

module.exports = function withReleaseNoInternet(config) {
  return withDangerousMod(config, [
    "android",
    (next) => {
      const dir = path.join(next.modRequest.platformProjectRoot, "app", "src", "release");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "AndroidManifest.xml"), RELEASE_MANIFEST);
      return next;
    },
  ]);
};
