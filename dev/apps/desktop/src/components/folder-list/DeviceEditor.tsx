import { DEVICE_TAG_CHARS, defaultDeviceName, ROW_NAME_MAX_CHARS } from "@upriv/shared";
import { useDeviceEditor, type DeviceEditorProps } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { Button } from "@/components/ui";
import { settingsControlClass } from "@/components/settings";

export function DeviceEditor(props: DeviceEditorProps) {
  const edit = useDeviceEditor(props);
  const { t } = useTranslation();

  if (!edit.canEdit) return null;
  const placeholder = defaultDeviceName(props.system, edit.number, t);
  const title = t("folder_list.rename");
  const hint =
    t("folder_list.hint") +
    (edit.first
      ? " " + t(props.kind === "backup" ? "folder_list.first_backup" : "folder_list.first_unlocked")
      : "");
  if (!edit.editing)
    return (
      <button
        type="button"
        className="text-xs font-medium text-accent hover:underline"
        onClick={edit.start}
      >
        {title}
      </button>
    );
  return (
    <div className="grid gap-2 rounded-xl bg-surface-container p-3 text-xs text-on-surface-variant">
      <label>
        {placeholder} · {props.id.slice(0, DEVICE_TAG_CHARS)}
        <input
          className={settingsControlClass}
          aria-label={title}
          placeholder={placeholder}
          value={edit.name}
          maxLength={ROW_NAME_MAX_CHARS}
          onChange={(event) => edit.change(event.target.value)}
          disabled={edit.busy}
        />
      </label>
      <p>{hint}</p>
      {edit.failed ? <p role="alert">{t("folder_list.failed")}</p> : null}
      <div className="flex gap-2">
        <Button disabled={edit.busy} onClick={() => void edit.save()}>
          {t("modal.settings.save")}
        </Button>
        <Button disabled={edit.busy} variant="secondary" onClick={edit.cancel}>
          {t("action.cancel")}
        </Button>
      </div>
    </div>
  );
}
