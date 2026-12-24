import { useTranslation } from "@/i18n";
import {
  CREATE_VAULT_STEPS,
  type CreateVaultStepId,
  type CreateVaultStepStatus,
} from "@upriv/shared";

interface CreateVaultStepNavProps {
  currentStep: CreateVaultStepId;
  stepStatuses: Record<CreateVaultStepId, CreateVaultStepStatus>;
  onSelectStep: (step: CreateVaultStepId) => void;
}

function stepButtonClass(isCurrent: boolean): string {
  return [
    // Always border-2 so the active step does not grow against the modal clip edge.
    "flex min-h-[3.25rem] w-full min-w-0 items-center gap-2 rounded-xl border-2 px-2 py-2 text-left transition-colors sm:gap-2 sm:px-2.5 sm:py-2.5",
    isCurrent
      ? "border-[var(--accent)] bg-surface-container"
      : "border-outline-variant bg-surface-container/50 hover:bg-surface-container/80",
  ].join(" ");
}

function stepBadgeClass(status: CreateVaultStepStatus): string {
  return [
    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold",
    status === "ready"
      ? "bg-vault-open/15 text-vault-open"
      : status === "error"
        ? "bg-on-error-container/15 text-on-error-container"
        : status === "waiting"
          ? "bg-[color-mix(in_srgb,var(--vault-status-recovery)_15%,transparent)] text-[var(--vault-status-recovery)]"
          : "bg-surface-container-highest text-on-surface-variant",
  ].join(" ");
}

function stepStatusClass(status: CreateVaultStepStatus): string {
  return [
    "block truncate text-[10px] uppercase tracking-wide",
    status === "ready"
      ? "text-vault-open"
      : status === "error"
        ? "text-on-error-container"
        : status === "waiting"
          ? "text-[var(--vault-status-recovery)]"
          : "text-on-surface-variant",
  ].join(" ");
}

export function CreateVaultStepNav({
  currentStep,
  stepStatuses,
  onSelectStep,
}: CreateVaultStepNavProps) {
  const { t } = useTranslation();

  return (
    <nav className="mb-3 min-w-0 shrink-0" aria-label={t("vault.create.step_nav")}>
      <ul className="flex gap-1.5 sm:gap-2">
        {CREATE_VAULT_STEPS.map((stepId, index) => {
          const status = stepStatuses[stepId];
          const isCurrent = currentStep === stepId;

          return (
            <li key={stepId} className="min-w-0 flex-1 basis-0">
              <button
                type="button"
                aria-current={isCurrent ? "step" : undefined}
                onClick={() => onSelectStep(stepId)}
                className={stepButtonClass(isCurrent)}
              >
                <span className={stepBadgeClass(status)} aria-hidden>
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 overflow-hidden">
                  <span className="block truncate text-xs font-medium text-on-surface">
                    {t(`vault.create.step.${stepId}`)}
                  </span>
                  <span className={stepStatusClass(status)}>
                    {t(`vault.create.step_status.${status}`)}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
