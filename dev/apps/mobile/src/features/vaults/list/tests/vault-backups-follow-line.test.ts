import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackupsFollowWork } from "@upriv/shared";
import { VaultBackupsFollowLine } from "../VaultBackupsFollowLine";

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({ ElapsedTime: "elapsed", JobStopButton: "stop" }));
vi.mock("@/theme", () => ({ useTheme: () => ({ typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const RUNNING: BackupsFollowWork = {
  askedAt: 1_000,
  startedAt: 2_000,
  timed: true,
  stop: "ready",
  stoppingSince: null,
};

let tree: ReactTestRenderer;
afterEach(() => act(() => tree.unmount()));

const onStop = vi.fn();
function show(work: BackupsFollowWork | undefined) {
  act(() => {
    tree = create(createElement(VaultBackupsFollowLine, { work, onStop }));
  });
  const of = (type: string) => tree.root.findAll((node) => (node.type as unknown) === type);
  return { text: of("text")[0]?.props.children, stop: of("stop")[0]?.props };
}

describe("VaultBackupsFollowLine", () => {
  it("shows the move with Stop, and a waiting one with Cancel", () => {
    const moving = show(RUNNING);
    expect(moving.text).toBe("vault.backups_follow.moving");
    expect(moving.stop).toMatchObject({ cancel: false, stoppable: true });
    moving.stop?.onStop();
    expect(onStop).toHaveBeenCalledOnce();
    act(() => tree.unmount());

    const waiting = show({ ...RUNNING, startedAt: null, stop: "cancel" });
    expect(waiting.text).toBe("vault.backups_follow.queued");
    expect(waiting.stop).toMatchObject({ cancel: true, stoppable: true });
  });

  it("shows nothing for a moment's work, or none", () => {
    expect(show({ ...RUNNING, askedAt: Date.now() }).text).toBeUndefined();
    act(() => tree.unmount());
    expect(show(undefined).text).toBeUndefined();
  });
});
