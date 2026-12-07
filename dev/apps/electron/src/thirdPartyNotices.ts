import path from "node:path";

const NOTICES_FILE = "THIRD-PARTY-NOTICES.txt";

/**
 * Where the third-party notices are: a package's resources
 * (`extraResources`), or, outside a package, where
 * `scripts/third-party-notices.mjs desktop` writes them in the dev tree,
 * beside the Electron app.
 */
export function thirdPartyNoticesPath(
  packaged: boolean,
  resourcesPath: string,
  appPath: string,
): string {
  return packaged
    ? path.join(resourcesPath, NOTICES_FILE)
    : path.join(appPath, "..", "..", "target", "notices", "desktop", NOTICES_FILE);
}
