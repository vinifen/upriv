import { useMemo } from "react";
import { findPasswordWeaknesses, type PasswordWeakness } from "../domain";

/**
 * What is objectively wrong with the new `password`, then what is easy to get
 * wrong when it is typed again; empty when neither is or the field is empty.
 * Recomputed only when an argument changes, so pass a `vaultText` that keeps
 * its identity between renders (memoize it).
 */
export function usePasswordWeaknesses(
  password: string,
  vaultText: readonly string[],
  currentPassword = "",
): PasswordWeakness[] {
  return useMemo(
    () => findPasswordWeaknesses(password, vaultText, currentPassword),
    [password, vaultText, currentPassword],
  );
}
