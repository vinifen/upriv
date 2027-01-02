import { type ReactNode, useEffect, useRef, useState } from "react";
import { Animated, BackHandler, Easing, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  MODAL_CLOSE_MS,
  MODAL_OPEN_MS,
  MODAL_SCALE_FROM,
  acquireOpenModal,
  releaseOpenModal,
} from "@upriv/shared";
import { Icon } from "@/components/icons";
import { IconButton } from "@/components/ui";
import { ScrimDismiss } from "@/components/ui/ScrimDismiss";
import { Text, textRow } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { modalShadow, radii, spacing } from "@/theme/tokens";

interface FileManagerModalProps {
  open: boolean;
  title: string;
  contextTitle?: string;
  onMinimize: () => void;
  onDismiss: () => void;
  /** When true, back / backdrop must not minimize (unsaved dialog active). */
  suspendMinimize?: boolean;
  /**
   * Keep children mounted after the overlay hides so minimized vaults can keep
   * in-flight import skeletons and session state.
   */
  keepMounted?: boolean;
  children: ReactNode;
}

const enterEase = Easing.bezier(0.22, 1, 0.36, 1);

/**
 * Desktop `FileManagerModal` parity: centered panel over scrim (not fullscreen).
 * Absolute overlay (not RnModal) so the floating dock can sit above — same as desktop z-index.
 */
export function FileManagerModal({
  open,
  title,
  contextTitle,
  onMinimize,
  onDismiss,
  suspendMinimize = false,
  keepMounted = false,
  children,
}: FileManagerModalProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  const [mounted, setMounted] = useState(open);
  const [collapsed, setCollapsed] = useState(!open);
  const [rootHeight, setRootHeight] = useState(0);
  // Hidden from the first frame: opened on mount, the panel fades in from
  // here, so it never paints whole before its entrance starts.
  const opacity = useRef(new Animated.Value(0)).current;
  const scale = useRef(new Animated.Value(MODAL_SCALE_FROM)).current;
  const enterStarted = useRef(false);
  const enterGen = useRef(0);

  // Desktop FM: `h-[calc(100vh-48px)]` with ~24px margins; keep safe-area, stay taller than generic modals.
  const framePadTop = Math.max(insets.top, 12);
  const framePadBottom = Math.max(insets.bottom, 12);
  const framePadH = spacing.sm;
  // The room the keyboard leaves, which the window's height does not follow: a
  // taller panel would push its top, with the name being typed, off the screen.
  const frameHeight = rootHeight > 0 ? rootHeight : windowHeight;
  const panelHeight = Math.max(0, frameHeight - framePadTop - framePadBottom);
  // Near-full width like desktop `sm:w-[calc(100vw-72px)]`.
  const panelWidth = Math.min(windowWidth - framePadH * 2, windowWidth - 16);

  const startEnter = () => {
    if (enterStarted.current) return;
    enterStarted.current = true;
    Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: MODAL_OPEN_MS,
        easing: enterEase,
        useNativeDriver: true,
      }),
      Animated.timing(scale, {
        toValue: 1,
        duration: MODAL_OPEN_MS,
        easing: enterEase,
        useNativeDriver: true,
      }),
    ]).start();
  };

  useEffect(() => {
    if (open) {
      const gen = ++enterGen.current;
      enterStarted.current = false;
      setMounted(true);
      setCollapsed(false);
      opacity.setValue(0);
      scale.setValue(MODAL_SCALE_FROM);
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => {
          if (gen === enterGen.current) startEnter();
        });
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }

    if (!mounted) return;

    const gen = ++enterGen.current;
    enterStarted.current = false;
    Animated.parallel([
      Animated.timing(opacity, {
        toValue: 0,
        duration: MODAL_CLOSE_MS,
        easing: enterEase,
        useNativeDriver: true,
      }),
      Animated.timing(scale, {
        toValue: MODAL_SCALE_FROM,
        duration: MODAL_CLOSE_MS,
        easing: enterEase,
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      if (!finished || gen !== enterGen.current) return;
      if (!keepMounted) setMounted(false);
      setCollapsed(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- animate on open edge only
  }, [open, keepMounted]);

  useEffect(() => {
    if (!open) return;
    acquireOpenModal();
    return () => releaseOpenModal();
  }, [open]);

  const back = useRef({ onMinimize, suspendMinimize });
  back.current = { onMinimize, suspendMinimize };
  // Registered once per opening, so a viewer that fills the screen over it,
  // registered after, takes Back first.
  useEffect(() => {
    if (!open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!back.current.suspendMinimize) back.current.onMinimize();
      return true;
    });
    return () => sub.remove();
  }, [open]);

  if (!mounted) return null;

  const showChrome = !collapsed;

  return (
    <View
      pointerEvents={showChrome ? "box-none" : "none"}
      style={showChrome ? styles.root : styles.collapsedHost}
      accessibilityViewIsModal={showChrome}
      onLayout={(event) => {
        // Hidden, it has no size, and the panel keeps the one it had.
        if (showChrome) setRootHeight(event.nativeEvent.layout.height);
      }}
    >
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.modalScrim, opacity }]}
      />

      <ScrimDismiss
        enabled={!suspendMinimize}
        onDismiss={onMinimize}
        accessibilityLabel={t("action.dismiss")}
      />

      <View
        pointerEvents="box-none"
        style={[
          styles.frame,
          {
            paddingTop: framePadTop,
            paddingBottom: framePadBottom,
            paddingHorizontal: framePadH,
          },
        ]}
      >
        <Animated.View
          accessibilityRole="summary"
          accessibilityLabel={[title, contextTitle].filter(Boolean).join(". ")}
          style={[
            styles.panel,
            modalShadow,
            {
              backgroundColor: colors.surfaceContainerHigh,
              width: panelWidth,
              height: panelHeight,
              opacity,
              transform: [{ scale }],
            },
          ]}
        >
          <View style={styles.header}>
            <Icon name="file-manager" size={13} color={colors.onSurfaceVariant} />
            <View style={styles.titles}>
              <Text style={[styles.title, { color: colors.onSurface }]} numberOfLines={1}>
                {title}
              </Text>
              {contextTitle ? (
                <>
                  <Text
                    style={[styles.separator, { color: colors.onSurfaceVariant }]}
                    accessible={false}
                  >
                    —
                  </Text>
                  <Text
                    style={[styles.context, { color: colors.onSurfaceVariant }]}
                    numberOfLines={1}
                  >
                    {contextTitle}
                  </Text>
                </>
              ) : null}
            </View>
            <IconButton
              label={t("modal.file_manager.action.minimize")}
              icon="minus"
              size={16}
              style={styles.chromeBtn}
              onPress={() => {
                if (suspendMinimize) return;
                onMinimize();
              }}
            />
            <IconButton
              label={t("modal.file_manager.action.dismiss")}
              icon="close"
              size={16}
              style={styles.chromeBtn}
              onPress={onDismiss}
            />
          </View>
          <View style={styles.body}>{children}</View>
        </Animated.View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 100,
    elevation: 100,
  },
  collapsedHost: {
    position: "absolute",
    width: 0,
    height: 0,
    overflow: "hidden",
    opacity: 0,
  },
  frame: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    zIndex: 1,
  },
  panel: {
    borderRadius: radii.lg,
    overflow: "hidden",
    flexDirection: "column",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    minHeight: 36,
    flexShrink: 0,
  },
  chromeBtn: {
    width: 28,
    height: 28,
    minWidth: 28,
    minHeight: 28,
    padding: 0,
  },
  titles: {
    ...textRow,
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  title: {
    flexShrink: 0,
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 16,
    includeFontPadding: false,
  },
  separator: {
    flexShrink: 0,
    fontSize: 12,
    lineHeight: 16,
    includeFontPadding: false,
  },
  context: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 16,
    includeFontPadding: false,
  },
  body: { flex: 1, minHeight: 0 },
});
