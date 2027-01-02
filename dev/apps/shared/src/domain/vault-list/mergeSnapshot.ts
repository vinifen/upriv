import type { VaultListItem } from "./types";

/**
 * `rows` with the row of `vaultId` saying whether zips of it are recorded
 * outside the data folder, as a close or Back up now answered, so the Delete
 * vault window's switch follows with no reload of the list. The same array
 * when the row already says so.
 */
export function withOutsideBackups(
  rows: VaultListItem[],
  vaultId: string,
  outsideBackups: boolean,
): VaultListItem[] {
  const at = rows.findIndex((row) => row.id === vaultId);
  if (at < 0 || rows[at]!.outsideBackups === outsideBackups) return rows;
  return rows.map((row, index) => (index === at ? { ...row, outsideBackups } : row));
}

/** An idle lock stays visible across a list refresh until the vault is open again. */
function carryAutoClosed(row: VaultListItem, previous: VaultListItem | undefined): VaultListItem {
  if (!previous?.autoClosed || row.session != null) return row;
  return { ...row, autoClosed: true };
}

function keepLocalSession(row: VaultListItem, previous: VaultListItem): VaultListItem {
  return {
    ...row,
    session: previous.session,
    lastAccessedAt: previous.lastAccessedAt || row.lastAccessedAt,
  };
}

/**
 * Apply a `vault_list` snapshot without letting a stale fetch overwrite a
 * newer local session write (open / closing / last-accessed).
 *
 * `closed` in the UI is `session == null` plus no in-flight pipeline. A late
 * list that still says "closed" after we opened (or "open" after we closed)
 * must not win if the runtime patch happened after that fetch started.
 *
 * Core never reports `closing` — only `open` or null. While the renderer is
 * flushing, keep local `closing` against a fresh list that still says `open`
 * **or** already says null (session removed in core before flush finishes).
 * The time of a newer local write goes with its session.
 */
export function mergeVaultListSnapshot(
  current: readonly VaultListItem[],
  incoming: readonly VaultListItem[],
  sessionWrites: ReadonlyMap<string, number>,
  fetchStartedAt: number,
): VaultListItem[] {
  const currentById = new Map(current.map((vault) => [vault.id, vault]));
  const incomingIds = new Set(incoming.map((row) => row.id));

  const merged = incoming.map((row) => {
    const previous = currentById.get(row.id);
    if (!previous) return row;

    // Renderer-only `closing` must survive until `revealClosed`, regardless of
    // whether core still reports open or has already dropped the session.
    let chosen: VaultListItem;
    if (previous.session === "closing" && row.session !== "closing") {
      chosen = keepLocalSession(row, previous);
    } else {
      const writtenAt = sessionWrites.get(row.id) ?? 0;
      chosen = writtenAt > fetchStartedAt ? keepLocalSession(row, previous) : row;
    }
    return carryAutoClosed(chosen, previous);
  });

  for (const previous of current) {
    if (incomingIds.has(previous.id)) continue;
    const writtenAt = sessionWrites.get(previous.id) ?? 0;
    if (writtenAt > fetchStartedAt) {
      merged.push(previous);
    }
  }

  return merged;
}
