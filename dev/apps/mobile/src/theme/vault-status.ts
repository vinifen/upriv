import type { ViewStyle } from "react-native";
import { vaultToneRuns, type VaultStatusTone } from "@upriv/shared";
import type { ThemeColors } from "./tokens";

interface ToneColors {
  foreground: string;
  badge: string;
  icon: string;
}

function toneColors(tone: VaultStatusTone, colors: ThemeColors): ToneColors | null {
  switch (tone) {
    case "open":
      return {
        foreground: colors.vaultStatusOpen,
        badge: colors.vaultOpenBadgeBg,
        icon: colors.vaultOpenIconBg,
      };
    case "recovery":
    case "recovering":
      return {
        foreground: colors.vaultStatusRecovery,
        badge: colors.vaultRecoveryBadgeBg,
        icon: colors.vaultRecoveryIconBg,
      };
    case "lifecycle":
      return {
        foreground: colors.vaultStatusLifecycle,
        badge: colors.vaultLifecycleBadgeBg,
        icon: colors.vaultLifecycleIconBg,
      };
    case "intake":
      return {
        foreground: colors.vaultStatusIntake,
        badge: colors.vaultIntakeBadgeBg,
        icon: colors.vaultIntakeIconBg,
      };
    case "outbound":
      return {
        foreground: colors.vaultStatusOutbound,
        badge: colors.vaultOutboundBadgeBg,
        icon: colors.vaultOutboundIconBg,
      };
    case "keys":
      return {
        foreground: colors.vaultStatusKeys,
        badge: colors.vaultKeysBadgeBg,
        icon: colors.vaultKeysIconBg,
      };
    case "erase":
      return {
        foreground: colors.vaultStatusErase,
        badge: colors.vaultEraseBadgeBg,
        icon: colors.vaultEraseIconBg,
      };
    case "closed":
    case "waiting":
      return null;
  }
}

/** The name circle, by tone: desktop `vaultToneIconClass`. */
export function vaultToneIconColors(
  tone: VaultStatusTone,
  colors: ThemeColors,
): { background: string; foreground: string } {
  const own = toneColors(tone, colors);
  return own
    ? { background: own.icon, foreground: own.foreground }
    : { background: colors.surfaceContainerHighest, foreground: colors.onSurfaceVariant };
}

/** The status badge, by tone: desktop `vaultToneBadgeClass`. */
export function vaultToneBadgeColors(
  tone: VaultStatusTone,
  colors: ThemeColors,
): { background: string; foreground: string } {
  const own = toneColors(tone, colors);
  return own
    ? { background: own.badge, foreground: own.foreground }
    : { background: colors.surfaceContainerHighest, foreground: colors.onSurfaceVariant };
}

/**
 * A vault row's surface and left border, by tone: desktop `vaultToneRowClass`.
 * A row whose work runs is dimmed slightly, as its badge pulses.
 */
export function vaultToneRowSurface(tone: VaultStatusTone, colors: ThemeColors): ViewStyle {
  const borderLeftColor =
    tone === "closed"
      ? "transparent"
      : (toneColors(tone, colors)?.foreground ?? colors.onSurfaceVariant);
  return {
    backgroundColor: colors.surfaceContainer,
    borderLeftWidth: 2,
    borderLeftColor,
    ...(vaultToneRuns(tone) ? { opacity: 0.95 } : {}),
  };
}
