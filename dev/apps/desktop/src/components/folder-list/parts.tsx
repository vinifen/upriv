import type { FolderPosition } from "@upriv/shared/react";
import type { MouseEvent, ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Button, DropdownMenu, IconButton, type DropdownMenuItem } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";

/** A choice's card: the accent border while it is the one to use, the attention border while it misses a step. */
export function rowCardClass(chosen: boolean, attention: boolean): string {
  // The ring thickens the border and takes no room, so a marked card's text stays in line.
  const border = attention
    ? "border-[var(--vault-status-recovery)] ring-1 ring-[var(--vault-status-recovery)]"
    : chosen
      ? "border-[var(--accent)] ring-1 ring-[var(--accent)]"
      : "border-outline-variant";
  return [
    "scroll-my-2 rounded-xl border bg-surface-container px-2.5 py-2 transition-colors motion-reduce:transition-none",
    border,
  ].join(" ");
}

/** A card that is no part of the order: a row Save takes off, a choice not in the list. */
export const LOOSE_CARD_CLASS =
  "rounded-xl border border-dashed border-outline-variant bg-surface-container px-2.5 py-2 transition-colors";

/** Where a line that belongs to a choice starts under it: under its text, past its place and grip. */
export function rowInsetClass(count: number): string {
  return count < 2 ? "pl-7" : "pl-12";
}

/** A choice's place in the order; an empty mark for one that has none. */
export function PlaceMark({ place }: { place: number | null }) {
  const { t } = useTranslation();
  return (
    <span
      className={[
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums",
        place === null
          ? "border border-dashed border-outline-variant"
          : place === 1
            ? "bg-[color-mix(in_srgb,var(--accent)_22%,transparent)] text-on-surface"
            : "bg-surface-container-highest text-on-surface-variant",
      ].join(" ")}
    >
      {place === null ? null : (
        <>
          <span aria-hidden>{place}</span>
          <span className="sr-only">{t("folder_list.position", { number: place })}</span>
        </>
      )}
    </span>
  );
}

type BadgeKind = "in_use" | "next_unlock" | "unsaved" | "removing" | "deleting";

const BADGE: Record<BadgeKind, { key: I18nKey; className: string }> = {
  in_use: {
    key: "folder_list.badge.in_use",
    className: "bg-[color-mix(in_srgb,var(--vault-status-open)_20%,transparent)] text-vault-open",
  },
  next_unlock: {
    key: "folder_list.badge.next_unlock",
    className: "bg-[color-mix(in_srgb,var(--vault-status-open)_20%,transparent)] text-vault-open",
  },
  unsaved: {
    key: "folder_list.badge.unsaved",
    className: "bg-[color-mix(in_srgb,var(--accent)_18%,transparent)] text-on-surface",
  },
  removing: {
    key: "folder_list.badge.removing",
    className: "bg-surface-container-highest text-on-surface-variant",
  },
  deleting: {
    key: "folder_list.badge.deleting",
    className: "bg-error-container/20 text-on-error-container",
  },
};

/**
 * A word beside a choice's name: In use (the saved folder Upriv uses now),
 * Next unlock (the one the next unlock would use), Not saved (a row a save would
 * write: new, or with another name or path), or what Save does to it.
 */
export function ListBadge({ kind }: { kind: BadgeKind }) {
  const { t } = useTranslation();
  return (
    <span
      className={[
        "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
        BADGE[kind].className,
      ].join(" ")}
    >
      {t(BADGE[kind].key)}
    </span>
  );
}

/**
 * What a choice says: its name with its badges, a description, its folder
 * (as a list shows it, the address it stands for on hover), then any lines
 * under them (a problem, a status).
 */
export function RowText({
  title,
  strikethrough = false,
  badges,
  description,
  folder,
  fullFolder,
  children,
}: {
  title: string;
  strikethrough?: boolean;
  badges?: ReactNode;
  description?: string;
  folder?: string | null;
  /** The folder as typed, when the shown name differs from it. */
  fullFolder?: string;
  children?: ReactNode;
}) {
  return (
    <span className="block min-w-0 flex-1">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className={[
            "min-w-0 break-words text-sm font-medium leading-snug text-on-surface",
            strikethrough ? "line-through" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {title}
        </span>
        {badges}
      </span>
      {description ? (
        <span className="mt-0.5 block text-xs leading-relaxed text-on-surface-variant">
          {description}
        </span>
      ) : null}
      {folder ? (
        <span
          className="mt-0.5 block break-all font-mono text-xs leading-relaxed text-on-surface-variant"
          title={fullFolder && fullFolder !== folder ? fullFolder : undefined}
        >
          {folder}
        </span>
      ) : null}
      {children}
    </span>
  );
}

/**
 * A choice's actions, behind one ⋯ button at its end. Labelled items, the
 * reason a disabled one waits under it.
 */
export function RowMenu({ name, items }: { name: string; items: DropdownMenuItem[] }) {
  const { t } = useTranslation();
  return (
    <DropdownMenu
      label={name}
      aboveModal
      trigger={
        <IconButton
          data-row-menu-trigger
          label={t("action.row_options", { name })}
          variant="ghost"
          className="-my-2 -mr-2"
        >
          <Icon name="more-horizontal" size={16} />
        </IconButton>
      }
      items={items}
    />
  );
}

/** Where a card's Use always sits: right before its ⋯. */
const USE_ALWAYS_CLASS = "-my-2 -mr-2 w-9 shrink-0";

/**
 * Use always: puts the choice called `name` first. The first card keeps the
 * button's room empty, so every ⋯ lines up; a list with one choice has neither.
 */
export function UseAlwaysButton({
  name,
  position,
  disabled = false,
  reason = null,
  onUse,
}: {
  name: string;
  position: FolderPosition;
  disabled?: boolean;
  /** Why it is disabled, when there is something to say. */
  reason?: string | null;
  onUse: () => void;
}) {
  const { t } = useTranslation();
  if (position.count < 2) return null;
  if (position.place === 1) return <span aria-hidden className={USE_ALWAYS_CLASS} />;
  const action = `${t("folder_list.action.use_always")}: ${name}`;
  const label = reason ? `${action}. ${reason}` : action;
  const use = (event: MouseEvent<HTMLButtonElement>) => {
    // The button goes once its card is first, so the focus stays on that card.
    event.currentTarget
      .closest("li")
      ?.querySelector<HTMLButtonElement>("button[data-row-menu-trigger]")
      ?.focus({ preventScroll: true });
    onUse();
  };
  return (
    // A disabled button takes no mouse, so its tooltip sits around it.
    <span title={label} className={USE_ALWAYS_CLASS}>
      <IconButton label={label} variant="ghost" disabled={disabled} onClick={use}>
        <Icon name="to-top" size={16} />
      </IconButton>
    </span>
  );
}

/** A question a row asks before it leaves the list, under it, with Cancel and its confirm. */
export function RowConfirm({
  question,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  question: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-outline-variant pt-2.5">
      <p className="min-w-0 flex-1 basis-48 text-xs leading-relaxed text-on-surface" role="alert">
        {question}
      </p>
      <div className="ml-auto flex shrink-0 gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t("action.cancel")}
        </Button>
        <Button variant="primary" size="sm" onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
