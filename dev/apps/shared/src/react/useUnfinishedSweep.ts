import { useEffect, useRef } from "react";
import { unfinishedVaultsRemovedText, type ListTranslate } from "../domain";
import type { VaultService } from "../services/vault/VaultService";

/**
 * Clear what a crash left from a job (a vault whose create or store copy
 * never finished, an unfinished export file), once the data folder is ready
 * and again for each new one. Everything one sweep found goes in one toast,
 * so one notice never hides another: an export to check, the vaults it
 * deleted (the list reloads to drop their rows), and the imports whose
 * backups it could not confirm. A sweep that ends after the screen moved on
 * still reports. A failure stays quiet: core keeps the record and logs it,
 * and the next launch tries again.
 */
export function useUnfinishedSweep(
  vaultService: Pick<VaultService, "sweepUnfinished">,
  ready: boolean,
  dataFolderEpoch: number,
  options: {
    nameOf: (id: string) => string;
    reload: () => void;
    show: (message: string, duration: number) => void;
    t: ListTranslate;
  },
): void {
  const report = useRef(options);
  report.current = options;
  useEffect(() => {
    if (!ready) return;
    void vaultService.sweepUnfinished().then(
      ({ removedVaults, needsReview, unconfirmedBackups }) => {
        const { nameOf, reload, show, t } = report.current;
        const messages: string[] = [];
        if (needsReview) messages.push(t("toast.export_review"));
        if (removedVaults.length) {
          messages.push(unfinishedVaultsRemovedText(removedVaults.map(nameOf), t));
          reload();
        }
        if (unconfirmedBackups.length) {
          messages.push(
            t("toast.import_backups_review", { names: unconfirmedBackups.map(nameOf).join(", ") }),
          );
        }
        if (messages.length) show(messages.join("\n"), 8000);
      },
      () => undefined,
    );
  }, [ready, dataFolderEpoch, vaultService]);
}
