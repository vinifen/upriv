import { Animated } from "react-native";
import { vaultToneRuns, type VaultStatusTone } from "@upriv/shared";
import { Text } from "@/components/ui/Text";
import { usePulseOpacity } from "@/hooks/usePulseOpacity";
import { useTranslation, type I18nKey } from "@/i18n";
import { useTheme } from "@/theme";
import { radii } from "@/theme/tokens";
import { vaultToneBadgeColors } from "@/theme/vault-status";
import { STATUS_BADGE_PADDING_Y } from "./lib/rowLetters";

interface VaultStatusBadgeProps {
  tone: VaultStatusTone;
  /** The row's status words (`VaultRowPresentation.labelKey`). */
  labelKey: I18nKey;
  /** In a narrow row: smaller, so the date fits beside it. */
  narrow?: boolean;
  /** How much the phone's letter size may enlarge it. */
  maxFontSizeMultiplier?: number;
}

/**
 * Uppercase mono chip — desktop `VaultStatusBadge`. The indicator pulses independently of the text.
 */
export function VaultStatusBadge({
  labelKey,
  tone: kind,
  narrow = false,
  maxFontSizeMultiplier,
}: VaultStatusBadgeProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const tone = vaultToneBadgeColors(kind, colors);
  const pulse = usePulseOpacity(vaultToneRuns(kind));

  return (
    <Animated.View
      style={{
        alignSelf: "flex-start",
        backgroundColor: tone.background,
        borderRadius: radii.xs,
        paddingHorizontal: narrow ? 6 : 8,
        // No `lineHeight` on the text: Android enlarges one past `maxFontSizeMultiplier`.
        paddingVertical: STATUS_BADGE_PADDING_Y,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
      }}
    >
      {vaultToneRuns(kind) ? (
        <Animated.View
          style={{
            opacity: pulse,
            backgroundColor: tone.foreground,
            width: 6,
            height: 6,
            borderRadius: 3,
            marginRight: 4,
          }}
        />
      ) : null}
      <Text
        maxFontSizeMultiplier={maxFontSizeMultiplier}
        style={{
          color: tone.foreground,
          fontFamily: "monospace",
          fontSize: narrow ? 9 : 11,
          fontWeight: "500",
          letterSpacing: 0.275,
          textTransform: "uppercase",
          includeFontPadding: false,
        }}
      >
        {t(labelKey).toLocaleUpperCase()}
      </Text>
    </Animated.View>
  );
}
