import { useState } from "react";
import { formatBytes, OVERWRITE_PROGRESS } from "@upriv/shared";
import type { OverwriteWindow } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import {
  Button,
  IconButton,
  JobProgressBar,
  JobStopButton,
  Modal,
  SwitchRow,
} from "@/components/ui";
import {
  droppedOsRootPaths,
  snapshotOsFileDrop,
} from "@/features/vaults/file-manager/lib/osFileDrop";
import { useTranslation } from "@/i18n";

export function OverwriteModal({ state }: { state: OverwriteWindow }) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const { job, preview, picking } = state;
  if (!state.open) return null;
  return (
    <Modal
      open
      title={t("overwrite.title")}
      titleIcon="trash"
      onClose={state.close}
      panelClassName="max-w-lg"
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
          <div
            data-overwrite-drop={picking ? undefined : ""}
            className={`rounded-xl border border-dashed p-5 text-center ${dragging ? "border-accent bg-accent/10" : "border-outline-variant bg-surface-container"}`}
            onDragOver={(event) => {
              event.stopPropagation();
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setDragging(false);
              const snapshot = snapshotOsFileDrop(event, { pathsOnly: true });
              void state.add(async () => {
                const paths = await droppedOsRootPaths(snapshot);
                if (!paths.length) throw new Error("Missing local paths");
                return paths.map((path) => ({ path, label: path }));
              });
            }}
          >
            <p className="mb-3 text-on-surface-variant">{t("overwrite.drop")}</p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="secondary" disabled={picking} onClick={() => void state.pick(false)}>
                {t("overwrite.files")}
              </Button>
              <Button variant="secondary" disabled={picking} onClick={() => void state.pick(true)}>
                {t("overwrite.folder")}
              </Button>
            </div>
          </div>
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
        {!!state.items.length && (
          <div className="divide-y divide-outline-variant">
            {state.items.map(({ path, label }, i) => {
              const item = preview?.items[i];
              return (
                <div key={path} className="flex items-center gap-2 py-1.5">
                  {item && <Icon name={item.folder ? "folder" : "file"} size={18} />}
                  <bdi className="min-w-0 flex-1 whitespace-pre-wrap break-all">{label}</bdi>
                  {item && (
                    <span className="shrink-0 text-xs text-on-surface-variant">
                      {formatBytes(item.bytes)}
                    </span>
                  )}
                  {!job && (
                    <IconButton
                      label={t("overwrite.remove", { name: label })}
                      size="sm"
                      disabled={picking}
                      onClick={() => state.remove(i)}
                    >
                      <Icon name="remove" size={16} />
                    </IconButton>
                  )}
                </div>
              );
            })}
            {preview && <p className="pt-3 font-medium">{state.summary}</p>}
          </div>
        )}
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
