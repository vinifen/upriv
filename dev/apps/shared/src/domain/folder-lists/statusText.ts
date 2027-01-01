import type { I18nKey } from "../../i18n/catalog";
import { formatBytes } from "../format/bytes";
import type { AttachAnswer } from "./attach";
import { choiceNameLabel, type ListTranslate } from "./labels";
import type { DataFolderStatus, FolderStatus } from "./status";
import { uprivFolderName } from "./paths";
import { isAway, type FolderState, type FolderSwitch } from "./switches";
import type { FolderListKind } from "./types";
import type { RowProblem } from "./changes";

/** A row's status line: what to say, and whether it is a problem. */
export interface StatusLine {
  tone: "checking" | "ok" | "problem";
  text: string;
}

const CHECKING = (t: ListTranslate): StatusLine => ({
  tone: "checking",
  text: t("folder_list.status.checking"),
});

/** What is wrong with the path of a row of a `list` list, for the line under it. */
export function rowProblemText(
  problem: RowProblem,
  list: FolderListKind,
  t: ListTranslate,
): string {
  const name = problem === "inside_upriv_folder" ? uprivFolderName(list) : null;
  return t(`folder_list.problem.${problem}`, name ? { name } : undefined);
}

/** The status line of an unlocked folder or backup row. `null` while its check runs. */
export function folderStatusLine(
  status: FolderStatus | null,
  list: "unlocked_folder" | "backup_folder",
  t: ListTranslate,
): StatusLine {
  if (!status) return CHECKING(t);
  if (status.state !== "ok")
    return { tone: "problem", text: t(`folder_list.status.${status.state}`) };
  const parts = foundParts(status, t);
  const details = status.details;
  if (!details) return okLine(parts, t);
  if (details.freeBytes !== null) {
    parts.push(t("folder_list.details.free", { size: formatBytes(details.freeBytes) }));
  }
  if (list === "unlocked_folder") {
    if (details.openVaults.length > 0) {
      parts.push(t("folder_list.details.open_vaults", { names: details.openVaults.join(", ") }));
    }
    if (details.plainLeft > 0) {
      parts.push(
        details.plainLeft === 1
          ? t("folder_list.details.plain_left_one")
          : t("folder_list.details.plain_left", { count: details.plainLeft }),
      );
    }
    if (details.noEncryptedFolder) {
      return {
        tone: "problem",
        text: [...parts, t("folder_list.details.no_encrypted_folder")].join(" · "),
      };
    }
  } else {
    const size = formatBytes(details.zipBytes);
    parts.push(
      details.zips === 1
        ? t("folder_list.details.zips_one", { size })
        : t("folder_list.details.zips", { count: details.zips, size }),
    );
    if (details.nextZipBytes !== null) {
      const short = details.freeBytes !== null && details.freeBytes < details.nextZipBytes;
      const next = t("folder_list.details.next_zip", { size: formatBytes(details.nextZipBytes) });
      if (short) return { tone: "problem", text: [...parts, next].join(" · ") };
      parts.push(next);
    }
    if (details.cloud) parts.push(t("folder_list.details.cloud"));
  }
  return okLine(parts, t);
}

/**
 * What a person can do about a saved row whose folder does not answer: `null`
 * for any other state, which connecting its drive does not solve.
 */
export function awayHintKey(state: FolderState): I18nKey | null {
  if (!isAway(state)) return null;
  return state === "upriv_folder_gone"
    ? "folder_list.row.upriv_folder_gone"
    : "folder_list.row.away";
}

/** Where the folder is, when it is not at the row's path. */
function foundParts(status: { foundAt?: string | null }, t: ListTranslate): string[] {
  return status.foundAt ? [t("folder_list.details.found_at", { path: status.foundAt })] : [];
}

function okLine(parts: readonly string[], t: ListTranslate): StatusLine {
  return { tone: "ok", text: parts.length > 0 ? parts.join(" · ") : t("folder_list.status.ok") };
}

/**
 * The status line of a folder of the data folder list, with where the rule
 * landed in it: the Upriv folder it opens, a folder it makes, and the other
 * data folders it holds. `null` while its check runs.
 */
export function dataFolderStatusLine(
  status: DataFolderStatus | null,
  t: ListTranslate,
): StatusLine {
  if (!status) return CHECKING(t);
  if (status.state !== "ok")
    return { tone: "problem", text: t(`folder_list.status.${status.state}`) };
  const inside = status.lands?.inside ?? null;
  const others = status.lands?.others ?? 0;
  const line = (tone: StatusLine["tone"], parts: string[]): StatusLine => {
    if (others > 0) {
      parts.push(
        others === 1
          ? t("folder_list.data_folder.others_one")
          : t("folder_list.data_folder.others", { count: others }),
      );
    }
    return { tone, text: parts.join(" · ") };
  };
  switch (status.content) {
    case "valid": {
      const parts = [...foundParts(status, t), t("folder_list.data_folder.valid")];
      if (status.details) {
        const size = formatBytes(status.details.sizeBytes);
        parts.push(
          status.details.vaults === 1
            ? t("folder_list.data_folder.valid_details_one", { size })
            : t("folder_list.data_folder.valid_details", { count: status.details.vaults, size }),
        );
      }
      if (inside) parts.push(t("folder_list.data_folder.in_child", { name: inside }));
      return line("ok", parts);
    }
    case "deleting":
      return { tone: "problem", text: t("folder_list.data_folder.deleting") };
    case "empty":
      if (status.lands?.newFolder) {
        return line("ok", [
          inside
            ? t("folder_list.data_folder.new_folder", { name: inside })
            : t("folder_list.data_folder.new_folder_here"),
        ]);
      }
      return line("ok", [
        inside
          ? t("folder_list.data_folder.empty_child", { name: inside })
          : t("folder_list.data_folder.empty"),
      ]);
    case "unrecognized":
      return { tone: "problem", text: t("folder_list.data_folder.unrecognized") };
    case "unreadable":
      return { tone: "problem", text: t("folder_list.data_folder.unreadable") };
    default:
      return { tone: "ok", text: t("folder_list.status.ok") };
  }
}

/** Non-blocking warning key when the data folder to open lives in a cloud-synced directory. */
export function dataFolderVolumeWarning(status: DataFolderStatus | null): I18nKey | null {
  if (!status || status.state !== "ok") return null;
  if (status.class === "cloud") return "modal.data_folder.cloud_warning";
  return null;
}

/** The toast of each list, by why the folder in use changed. */
const SWITCH_KEYS = {
  data_folder: {
    away: "folder_list.switch.data_folder_away",
    back: "folder_list.switch.data_folder_opened",
  },
  unlocked_folder: {
    away: "folder_list.switch.unlocked_folder_away",
    back: "folder_list.switch.unlocked_folder_back",
  },
  backup_folder: {
    away: "folder_list.switch.backup_folder_away",
    back: "folder_list.switch.backup_folder_back",
  },
} as const satisfies Record<FolderSwitch["list"], Record<"away" | "back", I18nKey>>;

/**
 * A switch as its toast says it: whose folder it is (`vaults`, for the lists
 * of a vault), the one in use now, why the first one is not, and where a
 * folder was found once its drive changed its letter.
 */
export function switchMessage(change: FolderSwitch, t: ListTranslate, vaults = ""): string {
  const { list, to, skipped, foundAt } = change;
  const folder = choiceNameLabel(to, t);
  const keys = SWITCH_KEYS[list];
  const parts = [
    skipped
      ? t(keys.away, {
          vaults,
          folder,
          first: choiceNameLabel(skipped.choice, t),
          reason: t(`folder_list.status.${skipped.reason}`),
        })
      : t(keys.back, { vaults, folder }),
  ];
  if (foundAt) parts.push(t("folder_list.switch.found_at", { folder, path: foundAt }));
  return parts.join(" ");
}

/**
 * What a toast says of an attach's answer, for the vault named `name`: `null`
 * when nothing is to tell, or a window asks about it.
 */
export function attachMessage(answer: AttachAnswer, t: ListTranslate, name: string): string | null {
  switch (answer.outcome) {
    case "mounted":
      return answer.switched ? switchMessage(answer.switched, t, name) : null;
    case "unavailable":
      return `${t("unlocked_folder.none.unavailable", { name })} ${t(`folder_list.status.${answer.reason}`)}.`;
    case "unset":
    case "driver_missing":
    case "failed":
      return t(`unlocked_folder.none.${answer.outcome}`, { name });
    case "off":
    case "needs_confirmation":
      return null;
  }
}

/**
 * Every switch of one action in one toast; `null` when there is none. Vaults
 * whose folder changed the same way (Close all) share one sentence.
 * `vaultName` names a vault by its id.
 */
export function switchesMessage(
  switches: readonly FolderSwitch[],
  t: ListTranslate,
  vaultName: (vaultId: string) => string = (vaultId) => vaultId,
): string | null {
  const groups = new Map<string, { change: FolderSwitch; vaults: string[] }>();
  for (const { vault, ...change } of switches) {
    const key = JSON.stringify([change.list, change.to, change.skipped, change.foundAt]);
    const vaults = groups.get(key)?.vaults ?? [];
    groups.set(key, {
      change,
      vaults: vault === undefined ? vaults : [...vaults, vaultName(vault)],
    });
  }
  if (groups.size === 0) return null;
  return [...groups.values()]
    .map(({ change, vaults }) => switchMessage(change, t, vaults.join(", ")))
    .join(" ");
}
