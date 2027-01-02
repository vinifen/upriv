import { forwardRef } from "react";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- the one place that makes it
import { Text as NativeText, type TextProps, type ViewStyle } from "react-native";
import { useTextMetricsMark } from "@/lib/textMetrics";

/** A prop only iOS draws with, and Android compares before it reuses a text's measure. */
const RAMPS = [
  "body",
  "callout",
  "caption1",
  "caption2",
  "footnote",
  "headline",
  "largeTitle",
  "subheadline",
  "title1",
  "title2",
  "title3",
] as const satisfies readonly TextProps["dynamicTypeRamp"][];

/**
 * For a row that holds a text cut at its end beside something else. The row otherwise takes the
 * text's width up to the last whole word that fits, and leaves the rest of its room empty.
 */
export const textRow = { overflow: "scroll" } as const satisfies ViewStyle;

/** Every text of the app. It takes its new room when the phone's settings change its letters. */
export const Text = forwardRef<NativeText, TextProps>(function Text(props, ref) {
  const mark = useTextMetricsMark();
  const ramp = mark === null ? undefined : RAMPS[mark % RAMPS.length];
  return <NativeText ref={ref} dynamicTypeRamp={ramp} {...props} />;
});
