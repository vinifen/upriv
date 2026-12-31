import { isWindowsReservedName } from "../format/windowsReserved";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../vault/constants";

/**
 * Whether `id` is a group's id, as core `slug_id_is_valid`: `[a-z0-9-]+`,
 * 1–64, no hyphen at either end, not a Windows device name.
 */
export function slugIdIsValid(id: string): boolean {
  return (
    id.length <= VAULT_DISPLAY_NAME_MAX_LENGTH &&
    /^[a-z0-9]+(-+[a-z0-9]+)*$/.test(id) &&
    !isWindowsReservedName(id)
  );
}
