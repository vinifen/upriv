import type { VaultStatusTone } from "@upriv/shared";

const ROW_SURFACE =
  "border-l-2 bg-surface-container hover:bg-surface-row-hover [&:has(button:hover)]:bg-surface-container";
/** A row whose work runs is dimmed slightly, as its badge pulses. */
const RUNNING_ROW = `${ROW_SURFACE} opacity-95`;

/** A vault row's surface and left border, by its tone. */
export const vaultToneRowClass = {
  open: `${ROW_SURFACE} border-vault-open`,
  closed: `${ROW_SURFACE} border-transparent`,
  recovery: `${ROW_SURFACE} border-vault-recovery`,
  recovering: `${RUNNING_ROW} border-vault-recovery`,
  waiting: `${RUNNING_ROW} border-on-surface-variant`,
  lifecycle: `${RUNNING_ROW} border-vault-lifecycle`,
  intake: `${RUNNING_ROW} border-vault-intake`,
  outbound: `${RUNNING_ROW} border-vault-outbound`,
  keys: `${RUNNING_ROW} border-vault-keys`,
  erase: `${RUNNING_ROW} border-vault-erase`,
} as const satisfies Record<VaultStatusTone, string>;

/** The name circle, by tone. */
export const vaultToneIconClass = {
  open: "bg-[var(--vault-open-icon-bg)] text-vault-open",
  closed: "bg-surface-container-highest text-on-surface-variant",
  recovery: "bg-[var(--vault-recovery-icon-bg)] text-vault-recovery",
  recovering: "bg-[var(--vault-recovery-icon-bg)] text-vault-recovery",
  waiting: "bg-surface-container-highest text-on-surface-variant",
  lifecycle: "bg-[var(--vault-lifecycle-icon-bg)] text-vault-lifecycle",
  intake: "bg-[var(--vault-intake-icon-bg)] text-vault-intake",
  outbound: "bg-[var(--vault-outbound-icon-bg)] text-vault-outbound",
  keys: "bg-[var(--vault-keys-icon-bg)] text-vault-keys",
  erase: "bg-[var(--vault-erase-icon-bg)] text-vault-erase",
} as const satisfies Record<VaultStatusTone, string>;

/** The status badge, by tone. */
export const vaultToneBadgeClass = {
  open: "bg-[var(--vault-open-badge-bg)] text-vault-open",
  closed: "bg-surface-container-highest text-on-surface-variant",
  recovery: "bg-[var(--vault-recovery-badge-bg)] text-vault-recovery",
  recovering: "bg-[var(--vault-recovery-badge-bg)] text-vault-recovery",
  waiting: "bg-surface-container-highest text-on-surface-variant",
  lifecycle: "bg-[var(--vault-lifecycle-badge-bg)] text-vault-lifecycle",
  intake: "bg-[var(--vault-intake-badge-bg)] text-vault-intake",
  outbound: "bg-[var(--vault-outbound-badge-bg)] text-vault-outbound",
  keys: "bg-[var(--vault-keys-badge-bg)] text-vault-keys",
  erase: "bg-[var(--vault-erase-badge-bg)] text-vault-erase",
} as const satisfies Record<VaultStatusTone, string>;
