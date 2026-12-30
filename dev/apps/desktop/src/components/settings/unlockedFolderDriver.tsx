import { useEffect, useState } from "react";
import type { HereDevice } from "@upriv/shared";
import { Button } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { isElectronRenderer } from "@/lib/invoke";
import { rpcFuseInstall, rpcFuseStatus, rpcWinFspInstall, rpcWinFspStatus } from "@/lib/rpc";

export type UnlockedFolderDriver = ReturnType<typeof useUnlockedFolderDriver>;

type UnlockedFolderDriverKind = "winfsp" | "fuse" | "none";

/**
 * The driver an encrypted vault's unlocked folder needs on this computer:
 * WinFsp on Windows, the distro FUSE package on Linux, none elsewhere.
 * `known` stays false until the device and the driver's status are read; a
 * switch that turns a folder on waits for it.
 */
export function useUnlockedFolderDriver(open: boolean, device: HereDevice | null) {
  const kind: UnlockedFolderDriverKind = !isElectronRenderer()
    ? "none"
    : device?.system === "windows"
      ? "winfsp"
      : device?.system === "linux"
        ? "fuse"
        : "none";
  const hasDevice = device !== null;
  const applicable = kind !== "none";
  const [status, setStatus] = useState<
    "checking" | "ready" | "missing" | "installing" | "unavailable" | "installed"
  >("checking");
  const known = status !== "checking";
  const busy = status === "installing";
  const missing = status === "missing" || status === "unavailable" || busy;

  useEffect(() => {
    if (!open) {
      setStatus("checking");
      return;
    }
    if (!applicable) {
      setStatus(hasDevice ? "ready" : "checking");
      return;
    }
    let cancelled = false;
    void (kind === "fuse" ? rpcFuseStatus() : rpcWinFspStatus())
      .then((row) => {
        if (cancelled) return;
        setStatus(row.applicable && !row.installed ? "missing" : "ready");
      })
      .catch(() => {
        if (cancelled) return;
        setStatus("missing");
      });
    return () => {
      cancelled = true;
    };
  }, [open, applicable, hasDevice, kind]);

  /** Only the install button can request system authorization. */
  async function install() {
    if (!known || busy || !applicable || !missing) return;
    setStatus("installing");
    try {
      const ok = kind === "fuse" ? await rpcFuseInstall() : await rpcWinFspInstall();
      setStatus(ok ? "installed" : "unavailable");
    } catch {
      setStatus("unavailable");
    }
  }

  return { status, missing, known, busy, install, kind, pending: !known || missing };
}

/**
 * The driver is missing while a folder is wanted: a step the person can take,
 * so it reads in the attention color, with its install button.
 */
export function driverNotice(driver: UnlockedFolderDriver, needed: boolean, selected: boolean) {
  if (!needed || (!driver.missing && !(selected && driver.status === "installed"))) return null;
  return <UnlockedFolderDriverNotice driver={driver} selected={selected} />;
}

function UnlockedFolderDriverNotice({
  driver,
  selected,
}: {
  driver: UnlockedFolderDriver;
  selected: boolean;
}) {
  const { kind, busy, install, status } = driver;
  const { t } = useTranslation();
  if (status === "installed") {
    return (
      <p role="status" className="text-xs text-on-surface">
        {t("unlocked_folder.driver.ready")}
      </p>
    );
  }
  const missingKey: I18nKey =
    kind === "fuse"
      ? "unlocked_folder.driver.fuse_missing"
      : "unlocked_folder.driver.winfsp_missing";
  const installKey: I18nKey =
    kind === "fuse"
      ? "modal.app_settings.action.install_fuse"
      : "modal.app_settings.action.install_driver";
  const busyKey: I18nKey =
    kind === "fuse"
      ? "modal.app_settings.action.install_fuse_busy"
      : "modal.app_settings.action.install_driver_busy";
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-xs leading-relaxed text-vault-recovery" role="status">
        {t(missingKey)}
      </p>
      {selected && status === "unavailable" ? (
        <p role="alert" className="text-xs text-on-error-container">
          {t(
            kind === "fuse"
              ? "unlocked_folder.driver.fuse_unavailable"
              : "unlocked_folder.driver.winfsp_unavailable",
          )}
        </p>
      ) : null}
      <Button
        type="button"
        variant="secondary"
        size="md"
        disabled={busy}
        onClick={() => {
          void install();
        }}
      >
        {busy ? t(busyKey) : t(installKey)}
      </Button>
    </div>
  );
}
