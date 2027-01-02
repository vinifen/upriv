import { useState } from "react";
import type { ChosenItemRow, ChosenKind } from "@upriv/shared";
import { Icon } from "@/components/icons";
import { Button, IconButton, PathLine } from "@/components/ui";
import {
  snapshotOsFileDrop,
  type OsDropSnapshot,
} from "@/features/vaults/file-manager/lib/osFileDrop";
import { useTranslation } from "@/i18n";

interface ChosenItemsPickerProps {
  disabled: boolean;
  /** Opens the system's file or folder screen. */
  onPick: (kind: ChosenKind) => void;
  onDrop: (snapshot: OsDropSnapshot) => void;
  /** What is dropped here is authorized by the shell to be overwritten. */
  originals?: boolean;
}

/** Where a window that takes several files and folders is given them: two buttons, or a drop. */
export function ChosenItemsPicker({
  disabled,
  onPick,
  onDrop,
  originals = false,
}: ChosenItemsPickerProps) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  return (
    <div
      data-overwrite-drop={originals && !disabled ? "" : undefined}
      className={[
        "rounded-xl border border-dashed p-5 text-center",
        dragging && !disabled
          ? "border-accent bg-accent/10"
          : "border-outline-variant bg-surface-container",
      ].join(" ")}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        if (!disabled) onDrop(snapshotOsFileDrop(event, { pathsOnly: true }));
      }}
    >
      <p className="mb-3 text-sm text-on-surface-variant">{t("chosen_items.drop")}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="secondary" disabled={disabled} onClick={() => onPick("file")}>
          {t("chosen_items.files")}
        </Button>
        <Button variant="secondary" disabled={disabled} onClick={() => onPick("folder")}>
          {t("chosen_items.folder")}
        </Button>
      </div>
    </div>
  );
}

interface ChosenItemListProps {
  items: readonly ChosenItemRow[];
  disabled?: boolean;
  /** Takes an item off the list. Left out while the list cannot change. */
  onRemove?: (index: number) => void;
}

/** What was chosen so far: each item's kind, name, and folder, and what takes it off the list. */
export function ChosenItemList({ items, disabled = false, onRemove }: ChosenItemListProps) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  return (
    <ul className="max-h-72 divide-y divide-outline-variant overflow-y-auto rounded-xl border border-outline-variant">
      {items.map(({ key, name, place, kind, detail }, index) => (
        <li key={key} className="flex items-center gap-3 px-3 py-2">
          <Icon name={kind} size={18} className="shrink-0 text-on-surface-variant" />
          <div className="min-w-0 flex-1">
            <bdi className="block whitespace-pre-wrap break-all text-sm text-on-surface">
              {name}
            </bdi>
            {place ? <PathLine path={place} className="text-xs text-on-surface-variant" /> : null}
          </div>
          {detail ? (
            <span className="shrink-0 text-xs text-on-surface-variant">{detail}</span>
          ) : null}
          {onRemove ? (
            <IconButton
              label={t("chosen_items.remove", { name })}
              size="sm"
              disabled={disabled}
              onClick={() => onRemove(index)}
            >
              <Icon name="remove" size={16} />
            </IconButton>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
