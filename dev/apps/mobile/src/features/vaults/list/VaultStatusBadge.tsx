import { Animated, Text } from "react-native";
import { vaultToneRuns, type VaultStatusTone } from "@upriv/shared";
import { usePulseOpacity } from "@/hooks/usePulseOpacity";
import { useTranslation, type I18nKey } from "@/i18n";
import { useTheme } from "@/theme";
import { radii } from "@/theme/tokens";
import { vaultToneBadgeColors } from "@/theme/vault-status";

interface VaultStatusBadgeProps {
  tone: VaultStatusTone;
  /** The row's status words (`VaultRowPresentation.labelKey`). */
  labelKey: I18nKey;
  /** In a narrow row: smaller, so the date fits beside it. */
  narrow?: boolean;
}

/**
 * Uppercase mono chip — desktop `VaultStatusBadge`. The indicator pulses independently of the text.
 */
export function VaultStatusBadge({ labelKey, tone: kind, narrow = false }: VaultStatusBadgeProps) {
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
        paddingVertical: 2,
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
        style={{
          color: tone.foreground,
          fontFamily: "monospace",
          fontSize: narrow ? 9 : 11,
          lineHeight: narrow ? 13.5 : 16.5,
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
