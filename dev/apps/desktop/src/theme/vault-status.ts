import type { I18nKey } from "@/i18n";
import type { VaultDisplayStatus } from "@upriv/shared";
import {
  vaultStatusColorVar as sharedVaultStatusColorVar,
  vaultStatusI18nKey as sharedVaultStatusI18nKey,
} from "@upriv/shared";

/** CSS custom property names — single source for vault row/dot colors (SDD §8.2). */
export const vaultStatusColorVar = sharedVaultStatusColorVar;

/** i18n keys for status labels — maps display status → catalog key. */
export const vaultStatusI18nKey = sharedVaultStatusI18nKey as Record<VaultDisplayStatus, I18nKey>;

/** Tailwind utility classes for row surface styling per status. */
export const vaultStatusRowClass = {
  open: "border-l-2 border-vault-open bg-surface-container hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  closed:
    "border-l-2 border-transparent bg-surface-container hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  recovery:
    "border-l-2 border-vault-recovery bg-surface-container hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  recovering:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  closing:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  opening:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  creating:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  importing:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  queued:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  exporting:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  backing_up:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  changing_password:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  changing_kdf:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  changing_storage:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  deleting:
    "border-l-2 border-vault-recovery/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
  deleting_backups:
    "border-l-2 border-vault-closed/60 bg-surface-container opacity-95 hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container",
} as const satisfies Record<VaultDisplayStatus, string>;

/** Status badge (uppercase mono chip) per display status. */
export const vaultStatusBadgeClass = {
  open: "bg-[var(--vault-open-badge-bg)] text-vault-open",
  closed: "bg-surface-container-highest text-on-surface-variant",
  recovery: "bg-[var(--vault-recovery-badge-bg)] text-vault-recovery",
  recovering: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  closing: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  opening: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  creating: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  importing: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  queued: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  exporting: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  backing_up: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  changing_password: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  changing_kdf: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  changing_storage: "bg-surface-container-highest text-on-surface-variant animate-pulse",
  deleting: "bg-[var(--vault-recovery-badge-bg)] text-vault-recovery",
  deleting_backups: "bg-surface-container-highest text-on-surface-variant animate-pulse",
} as const satisfies Record<VaultDisplayStatus, string>;

/** Leading circle icon tint on vault row. */
export const vaultStatusIconClass = {
  open: "bg-[var(--vault-open-icon-bg)] text-vault-open",
  closed: "bg-surface-container-highest text-on-surface-variant",
  recovery: "bg-[var(--vault-recovery-icon-bg)] text-vault-recovery",
  recovering: "bg-surface-container-highest text-on-surface-variant",
  closing: "bg-surface-container-highest text-on-surface-variant",
  opening: "bg-surface-container-highest text-on-surface-variant",
  creating: "bg-surface-container-highest text-on-surface-variant",
  importing: "bg-surface-container-highest text-on-surface-variant",
  queued: "bg-surface-container-highest text-on-surface-variant",
  exporting: "bg-surface-container-highest text-on-surface-variant",
  backing_up: "bg-surface-container-highest text-on-surface-variant",
  changing_password: "bg-surface-container-highest text-on-surface-variant",
  changing_kdf: "bg-surface-container-highest text-on-surface-variant",
  changing_storage: "bg-surface-container-highest text-on-surface-variant",
  deleting: "bg-[var(--vault-recovery-icon-bg)] text-vault-recovery",
  deleting_backups: "bg-surface-container-highest text-on-surface-variant",
} as const satisfies Record<VaultDisplayStatus, string>;
