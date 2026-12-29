/** Where a pre-release sits below its final version, which takes 99. */
const LABELS = { alpha: 0, beta: 30, rc: 60 };
const COUNTER_MAX = 29;
const FINAL = 99;
const PART_MAX = 99;

/**
 * Android's `versionCode` of a product version: it installs an update only over a lower one, so
 * the number rises with the version. `1.2.3-beta.4` is 1 02 03 34: the major, two digits each for
 * the minor and the patch, and two for the pre-release (`alpha.N` is N, `beta.N` 30 + N, `rc.N`
 * 60 + N, a final version 99). Throws on a version this has no place for.
 *
 * @param {string} version
 * @returns {number}
 */
export function androidVersionCode(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/.exec(version);
  if (!match) {
    throw new Error(
      `no Android versionCode for ${version}: expected X.Y.Z, or X.Y.Z-alpha.N, -beta.N, or -rc.N`,
    );
  }
  const [major, minor, patch, counter] = [match[1], match[2], match[3], match[5] ?? 0].map(Number);
  if (minor > PART_MAX || patch > PART_MAX || counter > COUNTER_MAX) {
    throw new Error(
      `no Android versionCode for ${version}: the minor and the patch go up to ${PART_MAX}, a pre-release up to ${COUNTER_MAX}`,
    );
  }
  const last = match[4] ? LABELS[match[4]] + counter : FINAL;
  return major * 1_000_000 + minor * 10_000 + patch * 100 + last;
}
