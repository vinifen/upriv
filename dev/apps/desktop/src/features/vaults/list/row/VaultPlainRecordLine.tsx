import { useState } from "react";
import {
  deviceName,
  unreachablePlainRecord,
  unreachablePlainRecordI18nKey,
  type PlainRecordForget,
  type VaultListItem,
} from "@upriv/shared";
import { useDeviceRegistry } from "@upriv/shared/react";
import { Button } from "@/components/ui";
import { useTranslation } from "@/i18n";

interface VaultPlainRecordLineProps {
  vault: VaultListItem;
  /** Check the recorded folders again (a list refresh). */
  onRetry: () => void;
  /** Drop the record: its files stay where they are. */
  onForget: (vault: VaultListItem, forget: PlainRecordForget) => void;
}

/**
 * A plain-text folder on record keeps the vault from opening while this
 * device cannot reach it, or while Upriv cannot read where it is: the row
 * names its device and folder, with Retry, or says the record does not read.
 * Forget asks first.
 */
export function VaultPlainRecordLine({ vault, onRetry, onForget }: VaultPlainRecordLineProps) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const [asking, setAsking] = useState(false);
  const record = vault.plainRecordUnreadable
    ? null
    : unreachablePlainRecord(vault.plainRecords ?? []);
  if (!vault.plainRecordUnreadable && !record) return null;
  const forget: PlainRecordForget = record ? { token: record.token } : { unreadable: true };
  const message = !record
    ? t("plain.record.unreadable")
    : t(unreachablePlainRecordI18nKey(record), {
        device: deviceName(record.device.id, record.device.system, deviceRegistry, t),
        path: record.path,
      });
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-2 text-xs"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <p className="min-w-0 flex-1 break-words text-on-error-container" role="alert">
        {asking ? t("plain.record.forget_confirm") : message}
      </p>
      {asking ? (
        <>
          <Button
            variant="danger"
            size="sm"
            onClick={() => {
              setAsking(false);
              onForget(vault, forget);
            }}
          >
            {t("plain.record.forget")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>
            {t("action.cancel")}
          </Button>
        </>
      ) : (
        <>
          {record ? (
            <Button variant="secondary" size="sm" onClick={onRetry}>
              {t("action.retry")}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={() => setAsking(true)}>
            {t("plain.record.forget")}
          </Button>
        </>
      )}
    </div>
  );
}
