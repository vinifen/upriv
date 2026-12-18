import { useEffect, useState } from "react";
import { useElapsed } from "@upriv/shared/react";
import { Button, ElapsedTime, JobStopButton, Modal } from "@/components/ui";
import { useAppSettingsContext } from "@/features/system/settings";
import { CloseNowModal } from "@/features/vaults/lifecycle";
import { useTranslation, type I18nKey } from "@/i18n";
import { useDesktopEvent } from "@/lib/useDesktopEvent";
import { quitCloseRuns, useQuitClose, type QuitCloseStage } from "@/lib/quitClose";
import { rpcVaultCloseHurry } from "@/lib/rpc";
import { saveThenQuit } from "@/lib/quitNow";
import { useRunningWork } from "@/lib/runningWork";

/** Each vault's line in the quit window, with the same words as its row. */
const QUIT_STAGE_LABEL: Record<QuitCloseStage, I18nKey> = {
  waiting: "vault.status.queued",
  flush: "vault.status.locking",
  rotate: "vault.status.deleting_backups",
  erase: "vault.status.erasing",
  backup: "vault.status.backing_up",
  closed: "vault.status.locked",
};

/** Keep a queued skip on its own row through the lock and backup phases. */
function QuitBackupStop({ id, stage }: { id: string; stage: QuitCloseStage }) {
  const { t } = useTranslation();
  const [requested, setRequested] = useState<number | null>(null);
  const [accepted, setAccepted] = useState(false);
  if (stage === "closed" || stage === "rotate") return null;
  if (accepted && stage !== "backup") {
    return <span className="text-xs text-on-surface-variant">{t("quit.backup_skipped")}</span>;
  }
  return (
    <JobStopButton
      size="sm"
      label={t(stage === "backup" ? "action.stop" : "quit.skip_backup")}
      stoppingSince={requested}
      stoppable
      onStop={() => {
        setRequested(Date.now());
        void rpcVaultCloseHurry(id, true).then(
          (ok) => (ok ? setAccepted(true) : setRequested(null)),
          () => setRequested(null),
        );
      }}
    />
  );
}

/** The quit dialog's Quit now: `vaultsOpen` is `null` when main could not tell in time. */
interface QuitNowRequest {
  id: number;
  vaultsOpen: boolean | null;
}

function parseQuitNowRequest(payload: unknown): QuitNowRequest | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { id, vaultsOpen } = payload as { id?: unknown; vaultsOpen?: unknown };
  if (typeof id !== "number") return null;
  return { id, vaultsOpen: typeof vaultsOpen === "boolean" ? vaultsOpen : null };
}

/**
 * Tells Electron main what runs, whenever it changes: main asks before
 * quitting, waits for the jobs on a normal quit, and keeps the computer awake.
 */
function useWorkReport(): void {
  const { items, closing } = useRunningWork();
  const jobs = items.length;
  useEffect(() => {
    window.upriv?.reportWork?.({ jobs, closing });
  }, [closing, jobs]);
}

/**
 * Shown after the quit dialog. A normal quit first lists the work still
 * running, each with Stop, then closes the open vaults with their backups,
 * one line per vault with its step (`useQuitClose`, the same words as its row).
 * With no vault open and no work running it says Upriv is quitting, and offers
 * Quit now only once that takes longer than a moment: core may still be
 * overwriting a plain-text export a stop left, and Quit now leaves the rest of
 * that file to the next launch.
 * Quit now has its own confirmation setting for both entry points.
 */
export function QuitClosingOverlay() {
  const { t } = useTranslation();
  const { settings, patchSettings } = useAppSettingsContext();
  const [active, setActive] = useState(false);
  const [now, setNow] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const { items } = useRunningWork();
  const closes = useQuitClose();
  useWorkReport();

  useDesktopEvent("quit_closing", (payload) => {
    const quitNow = (payload as { now?: unknown } | null)?.now === true;
    setNow(quitNow);
    if (quitNow) setConfirming(false);
    setStartedAt((current) => current ?? Date.now());
    setActive(true);
  });

  const asks = settings.ui.lifecycle_confirm_quit_now;
  // The quit dialog's Quit now, while this window decides whether to ask first.
  const [request, setRequest] = useState<QuitNowRequest | null>(null);
  useDesktopEvent("quit_now_requested", (payload) => {
    const next = parseQuitNowRequest(payload);
    if (!next) return;
    window.upriv?.quitNowTaken?.(next.id);
    if (!asks) return window.upriv?.quitNow?.(next.id);
    setRequest(next);
    setConfirming(true);
  });
  useDesktopEvent("quit_now_cancelled", () => {
    setRequest(null);
    setConfirming(false);
  });
  /** The quit window's Quit now, during a normal quit. */
  const requestCloseNow = () => {
    if (asks) setConfirming(true);
    else window.upriv?.quitNow?.();
  };
  /** One answer for both: the quit dialog's request, or the quit window's Quit now. */
  const confirmCloseNow = async (dontAskAgain: boolean) => {
    const id = request?.id;
    setConfirming(false);
    setRequest(null);
    const quit = () => window.upriv?.quitNow?.(id);
    if (dontAskAgain) {
      await saveThenQuit(() => patchSettings({ ui: { lifecycle_confirm_quit_now: false } }), quit);
    } else {
      quit();
    }
  };

  const vaultsOpen = request ? request.vaultsOpen : closes.length > 0;
  const workRunning = items.length > 0;
  const waiting = active && !now && workRunning;
  // No vault was open and no work runs: only a wipe in core can still hold the quit.
  const quittingOnly = !waiting && vaultsOpen === false;
  const lingering = useElapsed(active && quittingOnly ? startedAt : null)?.visible ?? false;

  return (
    <>
      <Modal
        open={active}
        title={t(
          waiting ? "quit.work.title" : quittingOnly ? "quit.quitting.title" : "quit.locking.title",
        )}
        titleIcon={waiting ? "clock" : quittingOnly ? "close" : "lock"}
        onClose={() => {}}
        dismissible={false}
        panelClassName={!waiting && vaultsOpen ? "max-w-xl" : "max-w-md"}
        rootClassName="z-[240]"
        footer={
          now || (quittingOnly && !lingering) ? undefined : (
            <div className="flex justify-end">
              <Button variant="danger" size="md" onClick={requestCloseNow}>
                {t("quit.quit_now")}
              </Button>
            </div>
          )
        }
      >
        {waiting ? (
          <div className="space-y-3">
            <p className="text-sm leading-relaxed text-on-surface-variant">
              {t(vaultsOpen ? "quit.work.body" : "quit.work.body_no_vault")}
            </p>
            <ul className="space-y-2">
              {items.map((item) => (
                <li
                  key={item.key}
                  className="flex items-center gap-3 rounded-xl bg-surface-container px-3 py-2"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-on-surface">
                    {item.label}
                  </span>
                  <ElapsedTime startedAt={item.startedAt} layout="inline" />
                  <JobStopButton
                    size="sm"
                    stoppingSince={item.stoppingSince}
                    stoppable={item.stoppable}
                    onStop={item.stop}
                  />
                </li>
              ))}
            </ul>
          </div>
        ) : vaultsOpen ? (
          <div className="space-y-3" aria-busy="true">
            <p className="text-sm leading-relaxed text-on-surface-variant">
              {t(now ? "quit.locking.body_now" : "quit.locking.body")}
            </p>
            <ul className="space-y-2">
              {closes.map((vault) => (
                <li
                  key={vault.vaultId}
                  className="flex items-center gap-3 rounded-xl bg-surface-container px-3 py-2"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-on-surface">
                    {vault.name}
                  </span>
                  <span
                    className={[
                      "shrink-0 text-xs",
                      vault.stage === "closed" ? "text-vault-open" : "text-on-surface-variant",
                    ].join(" ")}
                  >
                    {t(QUIT_STAGE_LABEL[vault.stage])}
                  </span>
                  {quitCloseRuns(vault.stage) ? (
                    <ElapsedTime startedAt={vault.startedAt} layout="inline" />
                  ) : null}
                  {!now && <QuitBackupStop id={vault.vaultId} stage={vault.stage} />}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="flex flex-col items-center text-center" aria-busy="true">
            <span
              className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-accent/30 border-t-accent"
              aria-hidden
            />
            <p className="mt-4 text-sm text-on-surface-variant">{t("quit.quitting.body")}</p>
            <ElapsedTime startedAt={startedAt} />
          </div>
        )}
      </Modal>
      <CloseNowModal
        target={confirming ? { kind: "quit", vaultsOpen, workRunning } : null}
        asks={asks}
        rootClassName="z-[250]"
        onCancel={() => {
          if (request) window.upriv?.quitNow?.(request.id, false);
          setRequest(null);
          setConfirming(false);
        }}
        onConfirm={confirmCloseNow}
      />
    </>
  );
}
