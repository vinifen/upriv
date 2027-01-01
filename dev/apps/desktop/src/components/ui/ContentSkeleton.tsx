import { useSkeletonDrawn } from "@upriv/shared/react";

const ROW_WIDTHS = ["w-11/12", "w-2/3", "w-4/5", "w-1/2", "w-3/4"] as const;

/** Holds the room of what a short read brings, and draws bars there while it lasts. */
export function ContentSkeleton({ label }: { label: string }) {
  const drawn = useSkeletonDrawn();
  return (
    <div
      role="status"
      aria-label={label}
      className={[
        "min-h-40 space-y-3 py-2",
        drawn ? "animate-pulse motion-reduce:animate-none" : "invisible",
      ].join(" ")}
    >
      {ROW_WIDTHS.map((width) => (
        <div
          key={width}
          aria-hidden
          className={`h-2.5 rounded bg-on-surface-variant/20 ${width}`}
        />
      ))}
    </div>
  );
}
