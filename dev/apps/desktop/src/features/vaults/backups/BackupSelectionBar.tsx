import type { BackupPanelKind } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { IconButton } from "@/components/ui";
import { useTranslation } from "@/i18n";

interface BackupSelectionBarProps {
  selectedCount: number;
  /** Some of them are not pinned yet. */
  canPin: boolean;
  pinDisabled: boolean;
  onPin: () => void;
  moveDisabled: boolean;
  exportDisabled: boolean;
  deleteDisabled: boolean;
  /** The panel open for the selection. */
  openPanel: BackupPanelKind | null;
  /** Open this panel for the selection, or close it when it is the open one. */
  onPanel: (kind: BackupPanelKind) => void;
}

/** What to do with the backups chosen in any section. Shown only while some are. */
export function BackupSelectionBar({
  selectedCount,
  canPin,
  pinDisabled,
  onPin,
  moveDisabled,
  exportDisabled,
  deleteDisabled,
  openPanel,
  onPanel,
}: BackupSelectionBarProps) {
  const { t } = useTranslation();
  const tone = (kind: BackupPanelKind) =>
    openPanel === kind ? "bg-surface-container-highest text-on-surface" : "";
  return (
    <div className="flex min-h-12 items-center gap-2 rounded-xl bg-surface-container py-1.5 pl-4 pr-2 sm:pr-3">
      <span className="min-w-0 flex-1 text-sm tabular-nums text-on-surface" role="status">
        {t("modal.backup.selected_count", { count: String(selectedCount) })}
      </span>
      <div className="flex shrink-0 items-center">
        {canPin ? (
          <IconButton
            label={t("modal.backup.pin_selected")}
            size="row"
            variant="row-action"
            disabled={pinDisabled}
            onClick={onPin}
          >
            <Icon name="pin" size={18} />
          </IconButton>
        ) : null}
        <IconButton
          label={t("modal.backup.move_selected")}
          size="row"
          variant="row-action"
          className={tone("move")}
          aria-expanded={openPanel === "move"}
          disabled={moveDisabled}
          onClick={() => onPanel("move")}
        >
          <Icon name="folder" size={18} />
        </IconButton>
        <IconButton
          label={t("modal.backup.export_selected")}
          size="row"
          variant="row-action"
          className={tone("export")}
          aria-expanded={openPanel === "export"}
          disabled={exportDisabled}
          onClick={() => onPanel("export")}
        >
          <Icon name="download" size={18} />
        </IconButton>
        <IconButton
          label={t("modal.backup.delete_selected")}
          size="row"
          variant="row-action"
          className={[
            tone("delete"),
            "hover:bg-error-container/20 hover:text-on-error-container",
          ].join(" ")}
          aria-expanded={openPanel === "delete"}
          disabled={deleteDisabled}
          onClick={() => onPanel("delete")}
        >
          <Icon name="trash" size={18} />
        </IconButton>
      </div>
    </div>
  );
}
