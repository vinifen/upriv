import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { PlainFolderStatus, PlainHeldFiles } from "./types";

interface Line {
  key: I18nKey;
  params?: I18nParams;
}

/** One kind of loss in the window that asks about it. */
export interface PlainHeldGroup {
  kind: "removed" | "shrunk";
  title: Line;
  paths: string[];
  /** How many more there are than `paths` names; `null` when it names them all. */
  more: Line | null;
}

function counted(count: number, one: I18nKey, many: I18nKey): Line {
  return count === 1 ? { key: one } : { key: many, params: { count: String(count) } };
}

/** What the window lists: the copies that are gone, then the ones that lost content. */
export function plainHeldGroups(
  held: Pick<PlainFolderStatus, "removed" | "shrunk">,
): PlainHeldGroup[] {
  const group = (
    kind: PlainHeldGroup["kind"],
    files: PlainHeldFiles,
    one: I18nKey,
    many: I18nKey,
  ): PlainHeldGroup[] => {
    if (files.count === 0) return [];
    const more = files.count - files.paths.length;
    return [
      {
        kind,
        title: counted(files.count, one, many),
        paths: files.paths,
        more: more > 0 ? counted(more, "plain.held.more_one", "plain.held.more") : null,
      },
    ];
  };
  return [
    ...group("removed", held.removed, "plain.held.removed_one", "plain.held.removed"),
    ...group("shrunk", held.shrunk, "plain.held.shrunk_one", "plain.held.shrunk"),
  ];
}
