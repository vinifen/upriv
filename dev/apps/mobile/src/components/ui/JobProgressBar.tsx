import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from "react-native";
import {
  jobProgressLine,
  jobProgressPercent,
  type JobProgress,
  type JobProgressCopy,
  type JobProgressStage,
} from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";
import { JobStepLine } from "./JobStepLine";

interface JobProgressBarProps {
  /** `null` until core first answers `job_status`. */
  progress: JobProgress | null;
  /** When core started the job; `null` while it waits for its turn (Queued…). */
  startedAt: number | null;
  /** Names the bar for assistive technology. */
  label: string;
  copy: JobProgressCopy;
  /**
   * Ordered steps of a multi-step job: maps each step onto one monotonic
   * 0..100 bar so moving from one step to the next never pulls the bar back.
   */
  stages?: readonly JobProgressStage[];
}

/**
 * How far a running job got: a bar, then a line with the bytes done of the
 * total (or the step name) and how long it has run.
 */
export function JobProgressBar({ progress, startedAt, label, copy, stages }: JobProgressBarProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const rawPercent = jobProgressPercent(progress, stages);
  const highWaterRef = useRef<{
    startedAt: number | null;
    stages: readonly JobProgressStage[] | undefined;
    max: number;
  }>({ startedAt, stages, max: 0 });
  if (highWaterRef.current.startedAt !== startedAt || highWaterRef.current.stages !== stages) {
    highWaterRef.current = { startedAt, stages, max: 0 };
  }
  const percent =
    stages && rawPercent !== null
      ? (highWaterRef.current.max = Math.max(highWaterRef.current.max, rawPercent))
      : rawPercent;
  const line = jobProgressLine(progress, copy);
  const [trackWidth, setTrackWidth] = useState(0);
  const [reduceMotion, setReduceMotion] = useState<boolean | null>(null);
  const sweep = useRef(new Animated.Value(0)).current;
  const indeterminate = percent === null;

  useEffect(() => {
    if (!indeterminate || trackWidth <= 0) return;
    let cancelled = false;
    let loop: Animated.CompositeAnimation | null = null;
    const startLoop = (reduced: boolean) => {
      if (cancelled) return;
      setReduceMotion(reduced);
      if (reduced) return;
      sweep.setValue(0);
      loop = Animated.loop(
        Animated.timing(sweep, {
          toValue: 1,
          duration: 1400,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      );
      loop.start();
    };
    void AccessibilityInfo.isReduceMotionEnabled().then(startLoop, () => startLoop(false));
    return () => {
      cancelled = true;
      loop?.stop();
    };
  }, [indeterminate, sweep, trackWidth]);

  const barWidth = trackWidth > 0 ? trackWidth / 3 : 0;
  const translateX = sweep.interpolate({
    inputRange: [0, 1],
    outputRange: [-barWidth, trackWidth],
  });

  return (
    <>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={label}
        accessibilityValue={percent === null ? undefined : { min: 0, max: 100, now: percent }}
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.width);
          if (next > 0 && next !== trackWidth) setTrackWidth(next);
        }}
        style={[styles.track, { backgroundColor: colors.surfaceContainerHighest }]}
      >
        {indeterminate ? (
          reduceMotion !== false || trackWidth <= 0 ? (
            <View
              key="indeterminate-static"
              style={[styles.fill, styles.fillReduced, { backgroundColor: colors.accent }]}
            />
          ) : (
            <Animated.View
              key="indeterminate"
              style={[
                styles.fill,
                styles.fillSweeping,
                {
                  backgroundColor: colors.accent,
                  width: barWidth,
                  transform: [{ translateX }],
                },
              ]}
            />
          )
        ) : (
          <View
            key="determinate"
            style={[styles.fill, { backgroundColor: colors.accent, width: `${percent}%` }]}
          />
        )}
      </View>
      <JobStepLine text={t(line.key, line.params)} startedAt={startedAt} />
    </>
  );
}

const styles = StyleSheet.create({
  track: {
    height: spacing.sm,
    borderRadius: radii.full,
    overflow: "hidden",
  },
  fill: { height: "100%", borderRadius: radii.full },
  fillSweeping: { opacity: 0.7 },
  fillReduced: { width: "100%", opacity: 0.45 },
});
