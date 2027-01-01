import { sameOrder, type Choice, type ListHere, type SessionEdit } from "../domain";

/** The choice of this run of Upriv in one list, as its cards show and change it. */
export interface FolderListSession<F extends string> {
  /** The choice that goes before the order once saved; `null` while the order decides. */
  chosen: Choice<F> | null;
  /** The card just chosen, which nothing uses before Save. */
  pending: Choice<F> | null;
  /** The first choice while the order alone tries it before the others: choosing it changes nothing. */
  triedFirst: Choice<F> | null;
  /** Core could not say which choice it holds. */
  failed: boolean;
  /** Use this choice this time. */
  choose: (choice: Choice<F>) => void;
  /** Give up the choice of this run. */
  release: () => void;
  /** Use always put a choice first: the order decides. */
  led: () => void;
  /** Cards moved: the folder in use stays the one in use. */
  moved: () => void;
}

interface SessionState<F extends string> extends Pick<
  FolderListSession<F>,
  "chosen" | "triedFirst" | "failed"
> {
  edit: SessionEdit<F> | undefined;
  saved: ListHere<F>;
  draft: ListHere<F>;
  /** The choice in use now, as saved. */
  used: Choice<F> | null;
  /** The choice the draft leads to. */
  leads: Choice<F> | null;
  stage: (edit: SessionEdit<F> | undefined) => void;
}

/** What the draft did to the choice of this run, and what each act on a card does to it. */
export function folderListSession<F extends string>({
  edit,
  saved,
  draft,
  chosen,
  triedFirst,
  failed,
  used,
  leads,
  stage,
}: SessionState<F>): FolderListSession<F> {
  const clicked = edit?.kept ? null : (edit?.choice ?? null);
  const pending =
    clicked !== null && clicked !== used && draft.order.includes(clicked) ? clicked : null;
  const asUsed: SessionEdit<F> = { choice: used, kept: true };
  return {
    chosen,
    pending,
    triedFirst,
    failed,
    choose: (choice) =>
      stage(choice === used && sameOrder(saved.order, draft.order) ? undefined : { choice }),
    // A card just chosen goes back to the folder in use; otherwise the order decides.
    release: () => stage(pending === null ? { choice: null } : asUsed),
    led: () => stage({ choice: null }),
    moved: () => {
      if (chosen !== null) return;
      if (!edit || edit.kept) stage(asUsed);
      else if (leads !== null) stage({ choice: leads });
    },
  };
}
