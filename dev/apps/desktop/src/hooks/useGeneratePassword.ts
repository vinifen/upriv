import {
  useGeneratePassword as useSharedGeneratePassword,
  type UseGeneratePasswordOptions,
} from "@upriv/shared/react";
import { useOptionalVaultSecurityService } from "@/platform/services";

export function useGeneratePassword(options: Omit<UseGeneratePasswordOptions, "vaultSecurity">) {
  const vaultSecurity = useOptionalVaultSecurityService();
  return useSharedGeneratePassword({ ...options, vaultSecurity });
}
