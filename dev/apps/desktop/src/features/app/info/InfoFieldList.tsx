import type { InfoField } from "@upriv/shared";
import { useToast } from "@upriv/shared/react";
import { CopyPathButton } from "@/components/CopyPathButton";
import { RevealPathButton } from "@/components/RevealPathButton";
import { Skeleton, SkeletonBar, Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { rpcOpenThirdPartyNotices } from "@/lib/rpc";

interface InfoFieldListProps {
  fields: InfoField[];
}

/** Label and value rows; a value still being read shows a skeleton bar in its place. */
export function InfoFieldList({ fields }: InfoFieldListProps) {
  const { t } = useTranslation();
  const { toast, show, dismiss } = useToast();
  const openNotices = async () => {
    try {
      await rpcOpenThirdPartyNotices();
    } catch {
      show(t("modal.info.toast.third_party_notices_failed"));
    }
  };
  return (
    <>
      <dl className="space-y-2.5">
        {fields.map((field) => (
          <div
            key={field.id}
            className="grid grid-cols-1 gap-0.5 sm:grid-cols-[minmax(9rem,38%)_1fr] sm:gap-x-4"
          >
            <dt className="text-xs text-on-surface-variant">{field.label}</dt>
            <dd className="flex min-w-0 items-start gap-0.5">
              {field.loading ? (
                <Skeleton
                  label={t("modal.info.loading")}
                  className="flex h-5 min-w-0 flex-1 items-center"
                >
                  <SkeletonBar className="w-2/5" />
                </Skeleton>
              ) : (
                <>
                  <span className="min-w-0 flex-1 whitespace-pre-line break-all font-mono text-sm text-on-surface">
                    {field.href ? (
                      <a href={field.href} target="_blank" rel="noreferrer" className="underline">
                        {field.value}
                      </a>
                    ) : field.opens === "third_party_notices" ? (
                      <button
                        type="button"
                        onClick={() => void openNotices()}
                        className="text-left underline"
                      >
                        {field.value}
                      </button>
                    ) : (
                      field.value
                    )}
                  </span>
                  <CopyPathButton path={field.openPath} />
                  <RevealPathButton path={field.openPath} />
                </>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <Toast toast={toast} onDismiss={dismiss} />
    </>
  );
}
