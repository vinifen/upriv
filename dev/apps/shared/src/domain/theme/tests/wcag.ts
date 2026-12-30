/** WCAG relative luminance of `hex`, laid at `alpha` over `base`. */
export function luminance(hex: string, base = "#000000", alpha = 1) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const channel = (rgb: string) => parseInt(rgb.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    const value = channel(hex) * alpha + channel(base) * (1 - alpha);
    return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}

export function contrast(a: number, b: number) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The color and alpha of a `#RRGGBBAA` background. */
export function layer(hex: string) {
  return { color: hex.slice(0, 7), alpha: parseInt(hex.slice(7, 9), 16) / 255 };
}
