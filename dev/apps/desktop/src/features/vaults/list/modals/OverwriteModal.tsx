import { OVERWRITE_PROGRESS } from "@upriv/shared";
import type { OverwriteWindow } from "@upriv/shared/react";
import { Button, JobProgressBar, JobStopButton, Modal, SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { original } from "@/lib/rpc";
import { droppedItems } from "../lib/vaultImportDrop";
import { ChosenItemList, ChosenItemsPicker } from "./ChosenItems";

export function OverwriteModal({ state }: { state: OverwriteWindow }) {
  const { t } = useTranslation();
  const { job, preview, picking } = state;
  if (!state.open) return null;
  return (
    <Modal
      open
      title={t("overwrite.title")}
      titleIcon="trash"
      onClose={state.close}
      size="form"
      footer={
        <div className="flex justify-end">
          {job ? (
            <JobStopButton
              stoppingSince={job.stoppingSince}
              stoppable={job.progress?.stoppable ?? true}
              onStop={state.stop}
            />
          ) : (
            <Button variant="danger" disabled={!state.ready} onClick={state.submit}>
              {t("overwrite.submit")}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4 text-sm">
        {!job && (
          <ChosenItemsPicker
            originals
            disabled={picking}
            onPick={(kind) => void state.pick(kind)}
            onDrop={(snapshot) =>
              void state.add(async () =>
                (await droppedItems(snapshot)).map(({ path, kind }) => original(path, kind)),
              )
            }
          />
        )}
        {job && (
          <div className="space-y-2" role="status">
            <JobProgressBar
              progress={job.progress}
              startedAt={job.startedAt}
              label={t("overwrite.title")}
              copy={OVERWRITE_PROGRESS}
            />
            {state.progress}
          </div>
        )}
        <ChosenItemList
          items={state.rows}
          disabled={picking}
          onRemove={job ? undefined : state.remove}
        />
        {preview && <p className="font-medium">{state.summary}</p>}
        <div className="space-y-1.5 rounded-lg bg-error-container/20 p-3">
          <p className="text-on-error-container">{state.warning}</p>
          {state.places.map((place) => (
            <p key={place} className="whitespace-pre-wrap break-all font-medium">
              <bdi>{place}</bdi>
            </p>
          ))}
          {state.notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
          <p className="text-xs text-on-surface-variant">{t("overwrite.limits")}</p>
        </div>
        {state.error && (
          <p role="alert" className="text-on-error-container">
            {state.error}
          </p>
        )}
        {state.failures.length > 0 && (
          <ul className="max-h-44 overflow-auto whitespace-pre-wrap break-all">
            {state.failures.map((detail) => (
              <li key={detail}>
                <bdi>{detail}</bdi>
              </li>
            ))}
          </ul>
        )}
        {state.moreFailures && (
          <Button variant="secondary" onClick={state.showMoreFailures}>
            {t("overwrite.more_failures")}
          </Button>
        )}
        {state.canRetry && (
          <Button variant="secondary" disabled={picking} onClick={state.retry}>
            {t("action.retry")}
          </Button>
        )}
        {state.confirmable && (
          <SwitchRow
            label={t("overwrite.confirm")}
            checked={state.confirmed}
            disabled={picking}
            onChange={state.setConfirmed}
          />
        )}
      </div>
    </Modal>
  );
}
