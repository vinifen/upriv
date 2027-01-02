import type { ComponentPropsWithoutRef } from "react";
import { useSkeletonDrawn } from "@upriv/shared/react";

interface SkeletonProps extends ComponentPropsWithoutRef<"span"> {
  /** What is being read, for a screen reader. */
  label: string;
}

/**
 * What stands in the place of what a short read brings. Its bars hold that
 * room from the start, so nothing moves, and are drawn only once the read
 * takes longer than a blink. Give it a `key` where one read follows another.
 */
export function Skeleton({ label, className = "block", ...rest }: SkeletonProps) {
  const drawn = useSkeletonDrawn();
  return (
    <span
      {...rest}
      role="status"
      aria-label={label}
      className={`${className} ${drawn ? "animate-pulse motion-reduce:animate-none" : "invisible"}`}
    />
  );
}

/** A line of text on its way; `className` says how wide. */
export function SkeletonBar({ className }: { className: string }) {
  return (
    <span aria-hidden className={`block h-2.5 rounded bg-on-surface-variant/20 ${className}`} />
  );
}

/** A card on its way: an option, or a folder of a list; `className` says how tall. */
export function SkeletonCard({ className }: { className: string }) {
  return <span aria-hidden className={`block rounded-xl bg-on-surface-variant/20 ${className}`} />;
}

const LINE_WIDTHS = ["w-11/12", "w-2/3", "w-4/5", "w-1/2", "w-3/4"] as const;

/** The skeleton of a window's text, or of a form. */
export function ContentSkeleton({ label }: { label: string }) {
  return (
    <Skeleton label={label} className="block min-h-40 space-y-3 py-2">
      {LINE_WIDTHS.map((width) => (
        <SkeletonBar key={width} className={width} />
      ))}
    </Skeleton>
  );
}
