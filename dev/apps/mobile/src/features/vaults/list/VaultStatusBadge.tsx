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
}

/**
 * Uppercase mono chip — desktop `VaultStatusBadge`. The indicator pulses independently of the text.
 */
export function VaultStatusBadge({ labelKey, tone: kind }: VaultStatusBadgeProps) {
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
        paddingHorizontal: 8,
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
          fontSize: 11,
          lineHeight: 16.5,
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
