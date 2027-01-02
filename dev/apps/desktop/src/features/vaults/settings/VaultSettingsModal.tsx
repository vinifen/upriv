import { isVaultChangeArea, type VaultListItem, type VaultSettingsAreaId } from "@upriv/shared";
import type { UseVaultChangeScreensOptions, VaultSettingsDraftOptions } from "@upriv/shared/react";
import { VaultChangeModal } from "./VaultChangeModal";
import { VaultGeneralModal } from "./VaultGeneralModal";
import { VaultGroupModal, type VaultGroupModalProps } from "./VaultGroupModal";

interface VaultSettingsModalProps
  extends
    Pick<
      VaultSettingsDraftOptions,
      | "pipeline"
      | "groups"
      | "takenNames"
      | "onSaved"
      | "onRenamed"
      | "onPersistBusyChange"
      | "onNotice"
      | "onClose"
    >,
    Pick<UseVaultChangeScreensOptions, "passwordChange" | "kdfChange" | "storageChange"> {
  vault: VaultListItem | null;
  /** The screen the row's Settings menu opened, or `null` while the window is closed. */
  area: VaultSettingsAreaId | null;
  onCommitGroupAssignment: VaultGroupModalProps["onCommit"];
}

/**
 * The settings window of a vault, one for each screen. All three stay mounted:
 * a save and a change go on after their window closes.
 */
export function VaultSettingsModal({
  vault,
  area,
  pipeline,
  groups,
  takenNames,
  onSaved,
  onRenamed,
  onPersistBusyChange,
  onCommitGroupAssignment,
  passwordChange,
  kdfChange,
  storageChange,
  onNotice,
  onClose,
}: VaultSettingsModalProps) {
  return (
    <>
      <VaultGeneralModal
        vault={area === "general" ? vault : null}
        pipeline={pipeline}
        groups={groups}
        takenNames={takenNames}
        onSaved={onSaved}
        onRenamed={onRenamed}
        onPersistBusyChange={onPersistBusyChange}
        onNotice={onNotice}
        onClose={onClose}
      />
      <VaultGroupModal
        vault={area === "group" ? vault : null}
        groups={groups}
        onCommit={onCommitGroupAssignment}
        onNotice={onNotice}
        onClose={onClose}
      />
      <VaultChangeModal
        vault={vault}
        area={isVaultChangeArea(area) ? area : null}
        pipeline={pipeline}
        passwordChange={passwordChange}
        kdfChange={kdfChange}
        storageChange={storageChange}
        onNotice={onNotice}
        onClose={onClose}
      />
    </>
  );
}
