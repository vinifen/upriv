import { useFolderPosition, type FolderPosition, usePathPreview } from "@upriv/shared/react";
import { useEffect, useId, useRef, useState } from "react";
import { accountMarker, type DeviceSystem, ROW_NAME_MAX_CHARS } from "@upriv/shared";
import { PathField } from "@/components/PathField";
import { settingsControlClass } from "@/components/settings";
import { Button } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

/** A choice's place in the order, as a number the person types. */
export function PositionField({
  position,
  focus = false,
  className = "grid gap-1.5",
}: {
  position: FolderPosition;
  /** The field is the only one of its panel: it takes the focus as the panel opens. */
  focus?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const field = useFolderPosition(position);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus({ preventScroll: true });
  }, [focus]);
  return (
    <label className={[className, "text-xs font-medium text-on-surface-variant"].join(" ")}>
      {t("folder_list.field.position")}
      <input
        ref={ref}
        type="number"
        min={1}
        max={position.count}
        value={field.value}
        // The next digit replaces the place instead of joining it.
        onFocus={(event) => event.target.select()}
        onChange={(event) => field.change(event.target.value)}
        onBlur={field.onBlur}
        className={[settingsControlClass, "tabular-nums"].join(" ")}
      />
    </label>
  );
}

/** The editor of a fixed choice: its place is all the person changes. */
export function PositionEditor({ position }: { position: FolderPosition }) {
  return (
    <div className="mt-2.5 border-t border-outline-variant pt-2.5">
      <PositionField
        position={position}
        focus
        className="grid grid-cols-[auto_5rem] items-center justify-start gap-3"
      />
    </div>
  );
}

/**
 * A row's name, place, and path, edited in place under its text. The folder
 * itself holds the name, so a name that cannot change now (`nameHeld`) is
 * read only, with why. The path is editable text kept as typed, beside
 * Browse… when this device can pick (`pickFolder`); a pick that fails says
 * why under the path. Another device's rows are text only. A path an open
 * vault holds (`pathHeld`) is read only, with why. Each edit goes to the
 * window's draft at once, and the window's own Save, Apply, or Continue
 * writes it; Edit in the row's menu closes the fields again.
 */
export function RowEditor({
  position,
  name,
  nameHeld,
  path,
  system,
  pickStart = null,
  pickFolder,
  pathHeld = null,
  storedAs,
  onName,
  onPath,
}: {
  position: FolderPosition;
  name: string;
  /** Why the name cannot change now; `null` when it can. */
  nameHeld: string | null;
  path: string;
  system?: DeviceSystem;
  pickStart?: string | null;
  pickFolder?: (start: string | null) => Promise<string | null>;
  /** Why the path cannot change now; `null` when it can. */
  pathHeld?: string | null;
  /** What Save writes when the field shows a shorter form (a phone's address). */
  storedAs?: string;
  onName: (name: string) => void;
  onPath: (path: string) => void;
}) {
  const { t } = useTranslation();
  const preview = usePathPreview(path, !!pickFolder);
  const stored = storedAs ?? preview?.stored;
  const typed = path.trim();
  /** What the field leaves out: how the path is saved, or where a saved `~` leads here. */
  let note: string | null = null;
  if (typed && preview && !stored) note = t("folder_list.preview_unavailable");
  else if (stored && stored !== typed) note = t("folder_list.stored", { path: stored });
  else if (preview?.resolved && preview.resolved !== typed) {
    note = t("folder_list.resolved", { path: preview.resolved });
  }
  /** Why the last pick failed; `null` once a pick answers. */
  const [pickError, setPickError] = useState<I18nKey | null>(null);
  const nameId = useId();
  const nameNoteId = useId();
  const pathId = useId();
  const pathRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // A new row opens on its path: the step it still lacks.
    if (!path.trim()) pathRef.current?.focus();
    // Only when the editor opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = () => {
    if (!pickFolder) return;
    setPickError(null);
    const start =
      system && pickStart && accountMarker(system, pickStart.trim())
        ? (preview?.resolved ?? null)
        : pickStart;
    void pickFolder(start).then(
      (picked) => {
        if (!picked?.trim()) return;
        if (system && accountMarker(system, picked.trim()) === "media") {
          setPickError("folder_list.literal_marker");
          return;
        }
        onPath(picked.trim());
      },
      (error: unknown) => setPickError(desktopErrorI18nKey(error, "error.unexpected")),
    );
  };

  return (
    <div className="mt-2.5 grid gap-3 border-t border-outline-variant pt-2.5">
      <div className="flex items-start gap-3">
        <div className="grid min-w-0 flex-1 gap-1.5">
          <label htmlFor={nameId} className="text-xs font-medium text-on-surface-variant">
            {t("folder_list.field.name")}
          </label>
          <input
            id={nameId}
            type="text"
            value={name}
            maxLength={ROW_NAME_MAX_CHARS}
            readOnly={nameHeld !== null}
            placeholder={t("folder_list.field.name_placeholder")}
            aria-describedby={nameNoteId}
            onChange={(event) => onName(event.target.value)}
            className={settingsControlClass}
          />
          <p id={nameNoteId} className="text-xs leading-relaxed text-on-surface-variant">
            {nameHeld ?? t("folder_list.name.shared")}
          </p>
        </div>
        {position.count > 1 ? (
          <PositionField position={position} className="grid w-20 shrink-0 gap-1.5" />
        ) : null}
      </div>
      <div className="grid gap-1.5">
        <label htmlFor={pathId} className="text-xs font-medium text-on-surface-variant">
          {t("folder_list.field.path")}
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <PathField
            ref={pathRef}
            id={pathId}
            className="min-w-0 sm:flex-1"
            value={path}
            openPath={preview?.resolved ?? ""}
            readOnly={pathHeld !== null}
            placeholder={t("modal.folder_field.placeholder")}
            onChange={onPath}
          />
          {pickFolder && pathHeld === null ? (
            <Button variant="secondary" size="md" className="shrink-0" onClick={choose}>
              {t("folder_list.action.browse")}
            </Button>
          ) : null}
        </div>
        {pickError ? (
          <p role="alert" className="text-xs text-on-error-container">
            {t(pickError)}
          </p>
        ) : null}
        {pathHeld ? (
          <p className="text-xs leading-relaxed text-on-surface-variant">{pathHeld}</p>
        ) : null}
        {note ? <p className="break-all text-xs text-on-surface-variant">{note}</p> : null}
      </div>
    </div>
  );
}
