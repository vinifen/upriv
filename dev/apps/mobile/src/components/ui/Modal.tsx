import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Animated,
  Easing,
  KeyboardAvoidingView,
  Modal as RnModal,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon, type IconName } from "@/components/icons";
import {
  MODAL_CLOSE_MS,
  MODAL_OPEN_MS,
  MODAL_SCALE_FROM,
  MODAL_WIDTHS,
  acquireOpenModal,
  releaseOpenModal,
  type ModalSize,
} from "@upriv/shared";
import { useTheme } from "@/theme";
import { MODAL_MAX_HEIGHT_RATIO, modalShadow, radii, spacing } from "@/theme/tokens";
import { useTranslation } from "@/i18n";
import { noteIdleActivity } from "@/lib/idleActivity";
import { DropdownOverlayProvider, type DropdownOverlayHandle } from "./DropdownOverlayHost";
import { RevealScrollView } from "./RevealScrollView";
import { ScrimDismiss } from "./ScrimDismiss";
import { Text } from "./Text";

/** Desktop Modal CSS `cubic-bezier(0.22, 1, 0.36, 1)`. */
const enterEase = Easing.bezier(0.22, 1, 0.36, 1);

export interface ModalProps {
  open: boolean;
  title: string;
  /** Shown to the right of `title` (vault or group display name). */
  contextTitle?: string;
  titleIcon?: IconName;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** How wide it may grow, on a tablet or on its side. */
  size: ModalSize;
  /** When false, hide close control and ignore back / backdrop (blocking flows). */
  dismissible?: boolean;
  /**
   * When false, children are not wrapped in ScrollView — use for FlatList
   * or a caller-owned scroll pane (avoids VirtualizedList-in-ScrollView).
   */
  bodyScroll?: boolean;
  /** Smaller title cluster — File Manager / short dialogs. */
  compact?: boolean;
  /** Drawn over the dialog (toasts) — same window as `RnModal`. */
  overlay?: ReactNode;
}

/** Centered dialog — desktop Modal parity. */
export function Modal({
  open,
  title,
  contextTitle,
  titleIcon,
  onClose,
  children,
  footer,
  size,
  dismissible = true,
  bodyScroll = true,
  compact = false,
  overlay,
}: ModalProps) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { colors, typography } = useTheme();
  const { t } = useTranslation();
  const [mounted, setMounted] = useState(open);
  // The height the dialog's window gives it: less than the device's window
  // while the keyboard is open, so the panel stays above the keyboard.
  const [rootHeight, setRootHeight] = useState(0);
  // Hidden from the first frame: a dialog mounted open fades in from here, so
  // it never paints whole before its entrance starts.
  const opacity = useRef(new Animated.Value(0)).current;
  const scale = useRef(new Animated.Value(MODAL_SCALE_FROM)).current;
  const menus = useRef<DropdownOverlayHandle>(null);
  const enterStarted = useRef(false);
  const enterGen = useRef(0);

  useEffect(() => {
    if (!mounted) return;
    acquireOpenModal();
    return () => releaseOpenModal();
  }, [mounted]);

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
      setRootHeight(0);
      opacity.setValue(0);
      scale.setValue(MODAL_SCALE_FROM);
      // Fallback when `onShow` is late/missing (some Android builds).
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
      if (finished && gen === enterGen.current) setMounted(false);
    });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- animate on open edge only

  const framePadTop = Math.max(insets.top, spacing.md);
  const framePadBottom = Math.max(insets.bottom, spacing.md);
  const framePadH = spacing.md;
  const frameHeight = rootHeight > 0 ? rootHeight : windowHeight;
  const panelMaxH = useMemo(
    () =>
      Math.max(
        240,
        Math.round(frameHeight * MODAL_MAX_HEIGHT_RATIO) - framePadTop - framePadBottom,
      ),
    [frameHeight, framePadTop, framePadBottom],
  );

  if (!mounted) return null;

  const body = bodyScroll ? (
    <RevealScrollView
      style={styles.bodyScroll}
      contentContainerStyle={styles.body}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="none"
      bounces={false}
      nestedScrollEnabled
    >
      {children}
    </RevealScrollView>
  ) : (
    <View style={[styles.bodyScroll, styles.body, styles.bodyOwned]}>{children}</View>
  );

  return (
    <RnModal
      visible={mounted}
      animationType="none"
      transparent
      statusBarTranslucent
      onShow={startEnter}
      onRequestClose={() => {
        if (!menus.current?.back() && dismissible) onClose();
      }}
    >
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <DropdownOverlayProvider ref={menus}>
          <View
            style={styles.root}
            onLayout={(event) => setRootHeight(event.nativeEvent.layout.height)}
            onStartShouldSetResponderCapture={() => {
              noteIdleActivity();
              return false;
            }}
          >
            <Animated.View
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { backgroundColor: colors.modalScrim, opacity }]}
            />
            <ScrimDismiss
              enabled={dismissible}
              onDismiss={onClose}
              accessibilityLabel={t("action.dismiss")}
            />
            <View
              style={[
                styles.frame,
                {
                  paddingTop: framePadTop,
                  paddingBottom: framePadBottom,
                  paddingHorizontal: framePadH,
                  zIndex: 1,
                },
              ]}
              pointerEvents="box-none"
            >
              <Animated.View
                accessibilityLabel={contextTitle ? `${title}. ${contextTitle}` : title}
                pointerEvents="auto"
                style={[
                  styles.panel,
                  {
                    backgroundColor: colors.surfaceContainerHigh,
                    maxWidth: MODAL_WIDTHS[size],
                    width: "100%",
                    maxHeight: panelMaxH,
                    opacity,
                    transform: [{ scale }],
                    paddingBottom: footer ? 0 : spacing.lg,
                  },
                ]}
              >
                <View style={[styles.header, compact ? styles.headerCompact : null]}>
                  <View style={styles.headerLeading}>
                    {titleIcon ? (
                      <Icon
                        name={titleIcon}
                        size={compact ? 15 : 16}
                        color={colors.onSurfaceVariant}
                      />
                    ) : null}
                    <View style={styles.titles}>
                      <Text
                        style={[
                          compact
                            ? [styles.titleCompact, { color: colors.onSurface }]
                            : typography.headline,
                          styles.headerType,
                          styles.title,
                          contextTitle ? styles.titleWithContext : null,
                        ]}
                        numberOfLines={1}
                      >
                        {title}
                      </Text>
                      {contextTitle ? (
                        <View style={styles.context}>
                          <Text
                            style={[
                              styles.headerType,
                              styles.contextTitle,
                              styles.separator,
                              { color: colors.onSurfaceVariant },
                            ]}
                            accessible={false}
                          >
                            —
                          </Text>
                          <Text
                            style={[
                              styles.headerType,
                              styles.contextTitle,
                              { color: colors.onSurfaceVariant },
                            ]}
                            numberOfLines={1}
                          >
                            {contextTitle}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>
                  {dismissible ? (
                    <Pressable
                      onPress={onClose}
                      hitSlop={12}
                      accessibilityRole="button"
                      accessibilityLabel={t("action.close")}
                      style={styles.closeBtn}
                    >
                      <Icon name="close" size={16} color={colors.onSurface} />
                    </Pressable>
                  ) : null}
                </View>

                {body}

                {footer ? <View style={styles.footer}>{footer}</View> : null}
              </Animated.View>
            </View>
            {overlay ? (
              <View pointerEvents="box-none" style={styles.overlay}>
                {overlay}
              </View>
            ) : null}
          </View>
        </DropdownOverlayProvider>
      </KeyboardAvoidingView>
    </RnModal>
  );
}

/** Between a window's title and the name beside it: the dash and the room around it. */
const TITLE_GAP = 30;

const styles = StyleSheet.create({
  root: { flex: 1 },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 2,
  },
  frame: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  panel: {
    flexDirection: "column",
    borderRadius: radii.lg,
    overflow: "visible",
    paddingTop: spacing.lg,
    paddingHorizontal: spacing.lg,
    ...modalShadow,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 14,
    paddingBottom: 22,
    gap: spacing.sm,
    flexShrink: 0,
  },
  headerCompact: {
    paddingTop: 4,
    paddingBottom: 14,
  },
  headerLeading: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  headerType: {
    includeFontPadding: false,
    textAlignVertical: "center",
    lineHeight: 18,
  },
  // The name goes to the next line when it does not fit beside the title. The
  // dash sits in the gap beside the title, so there it is clipped.
  titles: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    rowGap: spacing.xs,
    overflow: "hidden",
  },
  title: { flexShrink: 1 },
  titleCompact: { fontSize: 16, fontWeight: "600" },
  titleWithContext: { marginRight: TITLE_GAP },
  context: { flexShrink: 1 },
  contextTitle: { fontSize: 14, fontWeight: "400" },
  separator: { position: "absolute", left: -TITLE_GAP, width: TITLE_GAP, textAlign: "center" },
  closeBtn: {
    alignItems: "center",
    justifyContent: "center",
  },
  bodyScroll: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  body: {
    gap: spacing.md,
    paddingBottom: spacing.sm,
    flexGrow: 0,
  },
  bodyOwned: {
    overflow: "hidden",
  },
  footer: {
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    gap: spacing.sm,
    flexShrink: 0,
  },
});
