import type { PlainFolderClass } from "../vault-plain";

/** An open vault whose unlocked folder its sealed index does not name yet: the person is asked. */
export interface FolderConfirm {
  vaultId: string;
  path: string;
  folderClass: PlainFolderClass | null;
  /** A plain-text vault: with no folder it does not stay open. */
  plain: boolean;
}

/** The questions waiting, asked one at a time from the first. A vault asks once. */
export function withFolderConfirm(
  waiting: readonly FolderConfirm[],
  asked: FolderConfirm,
): readonly FolderConfirm[] {
  return waiting.some((confirm) => confirm.vaultId === asked.vaultId)
    ? waiting.map((confirm) => (confirm.vaultId === asked.vaultId ? asked : confirm))
    : [...waiting, asked];
}

/** Without the question of `vaultId`: it was answered, or the vault closed. */
export function withoutFolderConfirm(
  waiting: readonly FolderConfirm[],
  vaultId: string,
): readonly FolderConfirm[] {
  return waiting.some((confirm) => confirm.vaultId === vaultId)
    ? waiting.filter((confirm) => confirm.vaultId !== vaultId)
    : waiting;
}
