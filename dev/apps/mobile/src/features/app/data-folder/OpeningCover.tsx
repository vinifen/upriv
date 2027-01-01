import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Dimensions,
  Easing,
  Image,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { DEFAULT_UI_THEME, OPENING_COVER_FADE_MS } from "@upriv/shared";
import type { DataFolderGateView } from "@upriv/shared/react";
import { Button } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { hideNativeSplash, isNativeSplashVisible } from "@/lib/nativeSplash";
import { ThemeScope, colorsForTheme, useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import splashImage from "../../../../assets/splash-icon.png";

const COVER_COLORS = colorsForTheme(DEFAULT_UI_THEME);
/** `imageWidth` of the `expo-splash-screen` plugin in `app.json` (same `splash-icon.png`). */
const SPLASH_IMAGE_SIZE = 150;
/** Tailwind `ease-in` (desktop `OpeningCover`); the native splash fade also accelerates. */
const COVER_EASING = Easing.bezier(0.4, 0, 1, 1);

type OpeningCoverProps = DataFolderGateView["cover"];

/**
 * JS twin of the native splash (same color, logo, and position), in the
 * default theme: it covers the app while a data folder opens, so the saved
 * theme, language, and rows of that one never change in sight.
 *
 * At launch the native splash stays up until the data folder is open, and
 * fades straight into the app, or until something must show under the icon,
 * in which case it hands off to this cover.
 */
export function OpeningCover(props: OpeningCoverProps) {
  const [logoTop, setLogoTop] = useState<number | null>(null);
  if (props.phase === "gone") return null;
  return (
    <ThemeScope theme={DEFAULT_UI_THEME}>
      <Cover {...props} logoTop={logoTop} onLogoTop={setLogoTop} />
    </ThemeScope>
  );
}

interface CoverProps extends OpeningCoverProps {
  logoTop: number | null;
  onLogoTop: (top: number) => void;
}

function Cover({ phase, line, stuck, retry, giveUp, logoTop, onLogoTop }: CoverProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const coverRef = useRef<View>(null);
  const [opacity] = useState(() => new Animated.Value(1));
  const up = phase === "up";
  const says = stuck !== null || line !== null;

  useEffect(() => {
    if (up) {
      opacity.setValue(1);
      return;
    }
    if (isNativeSplashVisible()) {
      opacity.setValue(0);
      hideNativeSplash();
      return;
    }
    const fade = Animated.timing(opacity, {
      toValue: 0,
      duration: OPENING_COVER_FADE_MS,
      easing: COVER_EASING,
      useNativeDriver: true,
    });
    fade.start();
    return () => fade.stop();
  }, [opacity, up]);

  useEffect(() => {
    if (up && says && logoTop !== null) hideNativeSplash();
  }, [logoTop, says, up]);

  const measureLogo = () => {
    coverRef.current?.measureInWindow((_x, y) => {
      onLogoTop(Dimensions.get("screen").height / 2 - y - SPLASH_IMAGE_SIZE / 2);
    });
  };

  return (
    <Animated.View
      ref={coverRef}
      onLayout={measureLogo}
      style={[styles.cover, { backgroundColor: COVER_COLORS.background, opacity }]}
      pointerEvents={up ? "auto" : "none"}
      accessibilityViewIsModal={up}
    >
      {up ? <StatusBar translucent backgroundColor="transparent" barStyle="light-content" /> : null}
      {logoTop === null ? null : (
        <>
          <Image
            source={splashImage}
            style={[styles.logo, { top: logoTop }]}
            resizeMode="contain"
            accessibilityIgnoresInvertColors
          />
          <View style={[styles.status, { top: logoTop + SPLASH_IMAGE_SIZE }]}>
            {stuck !== null ? (
              <>
                <Text style={[typography.bodyMuted, styles.text]} accessibilityRole="alert">
                  {stuck}
                </Text>
                <Button label={t("action.retry")} variant="primary" onPress={retry} />
              </>
            ) : line !== null ? (
              <>
                <ActivityIndicator size="large" color={colors.accent} />
                <Text style={[typography.bodyMuted, styles.text]}>{line}</Text>
                {giveUp !== null ? (
                  <Button
                    label={t("loading.give_up_opening")}
                    variant="secondary"
                    onPress={giveUp}
                  />
                ) : null}
              </>
            ) : null}
          </View>
        </>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 200,
    elevation: 200,
  },
  logo: {
    position: "absolute",
    alignSelf: "center",
    width: SPLASH_IMAGE_SIZE,
    height: SPLASH_IMAGE_SIZE,
  },
  status: {
    position: "absolute",
    left: spacing.xl,
    right: spacing.xl,
    alignItems: "center",
    gap: spacing.md,
  },
  text: { textAlign: "center" },
});
