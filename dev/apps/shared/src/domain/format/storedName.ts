/**
 * A name as Upriv keeps it: composed (NFC), with one space for each run of
 * whitespace and none at its ends. For the names of vaults, groups, and
 * backups: file manager names use `persistLogicalFileName`.
 */
export function normalizeStoredName(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/\p{White_Space}+/gu, " ")
    .replace(/^ | $/g, "");
}
