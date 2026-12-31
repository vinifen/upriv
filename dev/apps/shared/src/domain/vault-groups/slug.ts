import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../vault/constants";
import { slugIdIsValid } from "./slugId";

/** The slug of a group with nothing from A to Z or 0 to 9 in its name. */
const FALLBACK_SLUG = "vault";

/**
 * Slug of a group's name: accents dropped, and every run of characters outside
 * `a-z` and `0-9` one `-`.
 */
function groupSlug(displayName: string): string {
  const slug = displayName
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "");
  return cutSlug(slug, VAULT_DISPLAY_NAME_MAX_LENGTH) || FALLBACK_SLUG;
}

/** `slug` cut to `length`, with no `-` at its end. */
function cutSlug(slug: string, length: number): string {
  return slug.slice(0, length).replace(/-+$/, "");
}

/**
 * The id of a new group named `displayName`: its slug, or the slug with the
 * next free number (`work-2`) while a group has it. It names no folder, so two
 * groups may share a name.
 */
export function displayNameToGroupId(displayName: string, existingIds: readonly string[]): string {
  const slug = groupSlug(displayName);
  let id = slug;
  for (let number = 2; existingIds.includes(id) || !slugIdIsValid(id); number += 1) {
    const suffix = `-${number}`;
    id = `${cutSlug(slug, VAULT_DISPLAY_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
  }
  return id;
}
