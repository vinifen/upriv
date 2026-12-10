/** Leave full screen, when an image or a video fills it, so what Upriv shows next is seen. */
export function leaveFullscreen(): void {
  if (typeof document === "undefined" || !document.fullscreenElement) return;
  void document.exitFullscreen().catch(() => undefined);
}
