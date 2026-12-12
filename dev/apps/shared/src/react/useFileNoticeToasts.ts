import { useEffect, useRef } from "react";
import { fileNoticesMessage, type ListTranslate } from "../domain";
import type { FileNoticeFeed } from "../services";

/** Long enough to read a sentence that names a file. */
const FILE_NOTICE_TOAST_MS = 12_000;

/**
 * Toast what core did on its own to a file it could not read, as the
 * answers that carry it land (`fileNotices` of `data_folder_resolve` and
 * `vault_list`). Mounted once, above the Gate, so a notice shows whoever
 * asked and whatever screen is up.
 */
export function useFileNoticeToasts(
  feed: FileNoticeFeed,
  show: (message: string, durationMs?: number) => void,
  t: ListTranslate,
): void {
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(
    () =>
      feed.subscribe((notices) => {
        const message = fileNoticesMessage(notices, tRef.current);
        if (message) show(message, FILE_NOTICE_TOAST_MS);
      }),
    [feed, show],
  );
}
