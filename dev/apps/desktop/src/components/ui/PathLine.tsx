interface PathLineProps {
  path: string;
  className?: string;
}

/**
 * A path on one line, cut at its start when it does not fit: its end is what
 * tells one folder from another. The whole path stays in the text and in the
 * tooltip. The line runs right to left only to be cut there; `<bdi>` keeps
 * the path itself in its own order.
 */
export function PathLine({ path, className = "" }: PathLineProps) {
  return (
    <p
      dir="rtl"
      title={path}
      className={["truncate text-left", className].filter(Boolean).join(" ")}
    >
      <bdi dir="ltr">{path}</bdi>
    </p>
  );
}
