import { useEffect, useState } from "react";
import { closeNowNoticeKeys, quitNowNoticeKeys, type VaultListItem } from "@upriv/shared";
import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";

/** What Close now acts on: one vault, or every vault and job as Upriv quits. */
export type CloseNowTarget =
  | {
      kind: "vault";
      vault: VaultListItem;
      /** An editor tab in this vault has unsaved changes. */
      unsaved: boolean;
    }
  | {
      kind: "quit";
      /** `null` when the quit could not tell in time whether a vault is open. */
      vaultsOpen: boolean | null;
      workRunning: boolean;
    };

interface CloseNowModalProps {
  target: CloseNowTarget | null;
  /** The setting is on, so "Don't ask again" has something to turn off. */
  asks: boolean;
  /** Z-index / stacking layer override for the modal backdrop. */
  rootClassName?: string;
  onCancel: () => void;
  onConfirm: (dontAskAgain: boolean) => void;
}

/**
 * What Close now skips, before it runs: the one window for a vault's Close now
 * and the quit's, each with its own confirmation setting.
 */
export function CloseNowModal({
  target,
  asks,
  rootClassName = "z-[130]",
  onCancel,
  onConfirm,
}: CloseNowModalProps) {
  const { t } = useTranslation();
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const targetKey = target?.kind === "vault" ? `vault:${target.vault.id}` : (target?.kind ?? null);

  useEffect(() => {
    setDontAskAgain(false);
  }, [targetKey]);

  const quit = target?.kind === "quit";
  const title = quit ? "modal.quit_now.title" : "modal.lock_now.title";
  const notices = quit ? quitNowNoticeKeys(target) : target ? closeNowNoticeKeys(target.vault) : [];

  return (
    <Modal
      open={target !== null}
      title={t(title)}
      titleIcon={quit ? "close" : "lock"}
      contextTitle={target?.kind === "vault" ? target.vault.displayName : undefined}
      onClose={onCancel}
      panelClassName="max-w-md"
      rootClassName={rootClassName}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t("action.cancel")}
          </Button>
          <Button variant="danger" size="sm" onClick={() => onConfirm(dontAskAgain)}>
            {t(quit ? "quit.quit_now" : "modal.lock_now.confirm")}
          </Button>
        </div>
      }
    >
      {target ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm leading-relaxed text-on-surface-variant">
            {t(quit ? "modal.quit_now.intro" : "modal.lock_now.intro")}
          </p>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm leading-relaxed text-on-surface-variant">
            {notices.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ul>
          {target.kind === "vault" && target.unsaved ? (
            <p className="text-sm font-medium leading-relaxed text-on-surface">
              {t("modal.lock_now.unsaved")}
            </p>
          ) : null}
          {asks ? (
            <div className="flex flex-col gap-1">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-on-surface-variant">
                <input
                  type="checkbox"
                  checked={dontAskAgain}
                  onChange={(event) => setDontAskAgain(event.target.checked)}
                  className="h-4 w-4 shrink-0 rounded border-outline-variant/50 bg-surface-container-high text-accent focus:ring-accent/40"
                />
                {t("modal.lock_now.dont_ask")}
              </label>
              {dontAskAgain ? (
                <p className="text-xs leading-relaxed text-on-surface-variant">
                  {t("modal.lock_now.dont_ask_hint")}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
