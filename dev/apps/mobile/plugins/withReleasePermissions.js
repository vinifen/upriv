const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

/**
 * What a release does not ask for, though the React Native template and its libraries declare it:
 * - `INTERNET`: Upriv makes no network request, and without it Android refuses one from any code
 *   in the APK.
 * - `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`: every folder comes from the system's
 *   picker, which grants that folder alone.
 * - `SYSTEM_ALERT_WINDOW` (draw over other apps): React Native's development overlays use it.
 */
const REMOVED = [
  "INTERNET",
  "READ_EXTERNAL_STORAGE",
  "SYSTEM_ALERT_WINDOW",
  "WRITE_EXTERNAL_STORAGE",
];

/**
 * The manifest of the release source set. Gradle merges it into release builds only. Debug builds
 * keep the permissions: the development client loads its JavaScript from Metro.
 */
const RELEASE_MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">

${REMOVED.map((name) => `    <uses-permission android:name="android.permission.${name}" tools:node="remove"/>`).join("\n")}
</manifest>
`;

module.exports = function withReleasePermissions(config) {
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
