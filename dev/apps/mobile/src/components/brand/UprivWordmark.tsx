import { isLightTheme } from "@upriv/shared";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Svg, { Circle, G, Path } from "react-native-svg";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";

interface UprivWordmarkProps {
  /** Rendered height in dp. */
  height?: number;
  style?: StyleProp<ViewStyle>;
}

/** Intrinsic SVG aspect: 229×72. */
const VB_W = 229;
const VB_H = 72;

/**
 * Upriv wordmark (same paths as desktop `Upriv-wordmark-*.svg`).
 * Use navy on light backgrounds and white on dark backgrounds.
 */
export function UprivWordmark({ height = 20, style }: UprivWordmarkProps) {
  const { t } = useTranslation();
  const { theme } = useTheme();
  const width = (VB_W / VB_H) * height;
  const ink = isLightTheme(theme) ? "#0B0E1E" : "#ffffff";

  return (
    <View
      style={[{ width, height, flexShrink: 0 }, style]}
      accessible
      accessibilityRole="header"
      accessibilityLabel={t("app.title")}
    >
      <Svg
        width={width}
        height={height}
        viewBox={`0 0 ${VB_W} ${VB_H}`}
        preserveAspectRatio="xMinYMid meet"
      >
        <G fill="none" stroke={ink} strokeWidth={10} strokeLinecap="round" strokeLinejoin="round">
          <Path d="M10 13H15V45.5C15 66.5 45 66.5 45 45.5V13" />
          <G transform="translate(3.125 5.925) scale(0.95)">
            <Path d="M73 19.5V58.5" />
            <Path strokeWidth={9.5} d="M73 35C73 14 102 14 102 35S73 56 73 35" />
            <Path d="M128 19.5V58.5M128 37Q128 26 139 26H146" />
            <Circle cx={171} cy={20} r={5.5} fill={ink} stroke="none" />
            <Path d="M171 34V58.5" />
            <Path strokeWidth={9.5} d="M195 19.25L211 57.75Q212.5 59.75 214 57.75L230 19.25" />
          </G>
        </G>
      </Svg>
    </View>
  );
}
