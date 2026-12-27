import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { RpcError } from "../core-rpc/errors";
import { parseFileNotices, type FileNotice } from "../file-notices";

/**
 * An open vault core ended by itself, as after a crash: its drive went away,
 * came back without something Upriv had written, or gave its place to another
 * one.
 */
export interface EndedVault {
  id: string;
  displayName: string;
}

/** `vault_sessions_ended`: each ended vault once, with the notices core has to say. */
export interface EndedSessionsAnswer {
  vaults: EndedVault[];
  fileNotices: FileNotice[];
}

export function parseEndedSessions(raw: unknown): EndedSessionsAnswer {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as {
    vaults?: unknown;
    fileNotices?: unknown;
  };
  if (!Array.isArray(body.vaults)) {
    throw new RpcError("invalid_response", "vault_sessions_ended: expected vaults array", raw);
  }
  return {
    vaults: body.vaults.map((item: unknown) => {
      const vault = (typeof item === "object" && item !== null ? item : {}) as Partial<EndedVault>;
      if (typeof vault.id !== "string" || typeof vault.displayName !== "string") {
        throw new RpcError("invalid_response", "vault_sessions_ended: invalid vault", raw);
      }
      return { id: vault.id, displayName: vault.displayName };
    }),
    fileNotices: parseFileNotices(body.fileNotices),
  };
}

/** Long enough to read what happened to several vaults, and what to do. */
export const ENDED_SESSIONS_TOAST_MS = 15_000;

/** The toast that names the vaults which ended with their drive. */
export function endedSessionsText(
  vaults: readonly EndedVault[],
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  const names = vaults.map((vault) => vault.displayName);
  return names.length === 1
    ? t("toast.vault_drive_lost_one", { name: names[0] ?? "" })
    : t("toast.vault_drive_lost", { names: names.join(", ") });
}
