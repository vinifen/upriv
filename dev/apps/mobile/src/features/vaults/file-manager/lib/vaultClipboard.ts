import { Clipboard } from "react-native";
import { copyMarkedOrPlain, type VaultFileSystemService } from "@upriv/shared";

/**
 * Copy `text` from the open vault `vaultId`: on the system clipboard with the
 * system's sensitive mark, cleared after the vault's clipboard timer and at
 * the vault's close while still in place. Only where core has no clipboard
 * (the mocks of Expo Go) does React Native copy it, unmarked; any other
 * failure rejects, and is the caller's failed copy. A copy Android makes
 * itself (press and hold in a field, a selection in the PDF page) is the
 * system's, and goes as Android makes it.
 */
export function copyFromVault(
  fs: Pick<VaultFileSystemService, "copyText">,
  vaultId: string,
  text: string,
): Promise<void> {
  return copyMarkedOrPlain(
    () => fs.copyText(vaultId, text),
    async () => Clipboard.setString(text),
  );
}
