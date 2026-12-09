import { useMemo, useRef, type ClipboardEvent } from "react";
import { copyMarkedOrPlain, type VaultFileSystemService } from "@upriv/shared";

/**
 * Copy `text` from the open vault `vaultId`: on the system clipboard with the
 * system's sensitive mark, cleared after the vault's clipboard timer and at
 * the vault's close while still in place. Only where core has no clipboard
 * does the browser copy it, unmarked; any other failure rejects, and is the
 * caller's failed copy.
 */
export function copyFromVault(
  fs: Pick<VaultFileSystemService, "copyText">,
  vaultId: string,
  text: string,
): Promise<void> {
  return copyMarkedOrPlain(
    () => fs.copyText(vaultId, text),
    () => navigator.clipboard.writeText(text),
  );
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** What a copy or a cut takes, and the field it takes it from, if any. */
export interface CopiedSelection {
  text: string;
  field: TextField | null;
}

/**
 * What a copy or a cut at `target` takes: a field's selection by its range
 * (the page's selection is empty inside a field), anything else's from the
 * page's selection. `null` leaves the event to the browser: nothing
 * selected, a password field, or a field whose type has no selection range.
 */
export function copiedSelection(target: EventTarget | null): CopiedSelection | null {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    if (target instanceof HTMLInputElement && target.type === "password") return null;
    const { selectionStart: start, selectionEnd: end } = target;
    if (start === null || end === null || start === end) return null;
    return { text: target.value.slice(start, end), field: target };
  }
  const text = window.getSelection()?.toString() ?? "";
  return text === "" ? null : { text, field: null };
}

/**
 * The copy and cut of a vault's file manager: every selection copied or cut
 * inside it (the editor, the preview, the PDF page, a search field, a
 * rename) goes through `copyText` (the file manager's [`copyFromVault`])
 * instead of the browser's own copy. A cut then takes the selection out of
 * its field at once, as the browser's would, so the field and its undo
 * follow; when the copy fails, `onFailed` says so and Undo brings the text
 * back. A cut outside an editable field is left to the browser, which cuts
 * nothing.
 */
export function useVaultClipboardEvents(
  copyText: (text: string) => Promise<void>,
  onFailed: () => void,
) {
  const latest = useRef({ copyText, onFailed });
  latest.current = { copyText, onFailed };
  return useMemo(() => {
    const handle = (event: ClipboardEvent<HTMLElement>, cut: boolean) => {
      const copied = copiedSelection(event.target);
      if (!copied) return;
      const field = copied.field;
      if (cut && (!field || field.readOnly || field.disabled)) return;
      event.preventDefault();
      latest.current.copyText(copied.text).catch(() => latest.current.onFailed());
      if (cut) document.execCommand("delete");
    };
    return {
      onCopy: (event: ClipboardEvent<HTMLElement>) => handle(event, false),
      onCut: (event: ClipboardEvent<HTMLElement>) => handle(event, true),
    };
  }, []);
}
