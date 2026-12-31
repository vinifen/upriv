import { DEVICE_TAG_CHARS, defaultDeviceName, ROW_NAME_MAX_CHARS } from "@upriv/shared";
import { useDeviceEditor, type DeviceEditorProps } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { IconButton } from "@/components/ui";
import { settingsControlClass } from "@/components/settings";
import { useTranslation } from "@/i18n";

export type DeviceNameEdit = ReturnType<typeof useDeviceEditor>;

/**
 * A device's name being renamed, in the place it shows: an input whose
 * placeholder is the default name, the device's tag beside it, Save and
 * Cancel as icons (Enter and Escape), and one line on where the name shows.
 * It saves at once: the name belongs to the data folder, not to one list's
 * draft.
 */
export function DeviceNameInput({
  edit,
  device,
}: {
  edit: DeviceNameEdit;
  device: DeviceEditorProps;
}) {
  const { t } = useTranslation();
  const placeholder = defaultDeviceName(device.system, edit.number, t);
  const label = t("folder_list.rename");
  const hint =
    t("folder_list.hint") +
    (edit.first
      ? " " +
        t(
          device.kind === "backup_folder"
            ? "folder_list.first_backup"
            : "folder_list.first_unlocked",
        )
      : "");
  return (
    <div className="min-w-0 flex-1 space-y-1.5">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          className={[settingsControlClass, "min-w-0 flex-1"].join(" ")}
          aria-label={label}
          placeholder={placeholder}
          value={edit.name}
          maxLength={ROW_NAME_MAX_CHARS}
          disabled={edit.busy}
          onChange={(event) => edit.change(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key !== "Enter" && event.key !== "Escape") return;
            event.stopPropagation();
            event.preventDefault();
            if (event.key === "Enter") void edit.save();
            else edit.cancel();
          }}
        />
        <span className="shrink-0 font-mono text-xs text-on-surface-variant">
          · {device.id.slice(0, DEVICE_TAG_CHARS)}
        </span>
        <IconButton
          label={t("modal.vault_settings.save")}
          variant="ghost"
          disabled={edit.busy}
          onClick={() => void edit.save()}
        >
          <Icon name="check" size={16} />
        </IconButton>
        <IconButton
          label={t("action.cancel")}
          variant="ghost"
          disabled={edit.busy}
          onClick={edit.cancel}
        >
          <Icon name="close" size={16} />
        </IconButton>
      </div>
      <p className="text-xs leading-relaxed text-on-surface-variant">{hint}</p>
      {edit.failed ? (
        <p className="text-xs text-on-error-container" role="alert">
          {t("folder_list.failed")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * This device's name above its list. With other devices in the list it is
 * the "This device" heading; alone, one compact line, shown only while the
 * name can be edited. The pencil beside it renames the device in place.
 */
export function DeviceHeading({
  device,
  name,
  withOthers,
  editable,
}: {
  device: DeviceEditorProps;
  name: string;
  /** Other devices are in the list: the heading shows whatever the pencil does. */
  withOthers: boolean;
  /** The list may change: a locked list offers no pencil. */
  editable: boolean;
}) {
  const { t } = useTranslation();
  const edit = useDeviceEditor(device);
  const canEdit = editable && Boolean(edit.canEdit);
  if (edit.editing && canEdit) return <DeviceNameInput edit={edit} device={device} />;
  if (!withOthers && !canEdit) return null;
  const pencil = canEdit ? (
    <IconButton label={t("folder_list.rename")} variant="ghost" size="sm" onClick={edit.start}>
      <Icon name="pencil" size={14} />
    </IconButton>
  ) : null;
  if (!withOthers)
    return (
      <div className="flex min-w-0 items-center gap-1 text-xs text-on-surface-variant">
        <span className="min-w-0 truncate">{t("folder_list.this_device_line", { name })}</span>
        {pencil}
      </div>
    );
  return (
    <div className="min-w-0">
      <span className="block text-[11px] font-semibold uppercase tracking-wide text-on-surface-variant">
        {t("folder_list.this_device")}
      </span>
      <div className="flex min-w-0 items-center gap-1">
        <span className="min-w-0 truncate text-sm font-medium text-on-surface">{name}</span>
        {pencil}
      </div>
    </div>
  );
}
