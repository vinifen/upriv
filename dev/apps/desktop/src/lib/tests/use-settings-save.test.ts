/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPERATION_LIMIT_MS } from "@upriv/shared";
import { useSettingsSave, type RunningSettingsSave, type SettingsSaved } from "@upriv/shared/react";

interface Props {
  windowKey: string | null;
  dataFolderEpoch: number;
}

const NOTES: Props = { windowKey: "notes", dataFolderEpoch: 1 };
const CLOSED: Props = { ...NOTES, windowKey: null };

function setup() {
  const onNotice = vi.fn();
  const view = renderHook(
    (props: Props) => useSettingsSave<string>({ ...props, onNotice, timedOut: "timed out" }),
    { initialProps: NOTES },
  );
  /** Starts a save of `values` that ends when the test says. */
  const start = (values = "draft") => {
    let resolve!: (saved: Partial<SettingsSaved>) => void;
    let reject!: (error: unknown) => void;
    let running!: RunningSettingsSave<string>;
    const work = vi.fn((save: RunningSettingsSave<string>) => {
      running = save;
      return new Promise<SettingsSaved>((done, fail) => {
        resolve = (saved) => done({ done: "done", notice: null, ...saved });
        reject = fail;
      });
    });
    act(() => view.result.current.run(values, work, (error) => (error === "told" ? null : "why")));
    return {
      work,
      running: () => running,
      land: (saved: Partial<SettingsSaved> = {}) => act(async () => resolve(saved)),
      fail: (error: unknown = "no") => act(async () => reject(error)),
    };
  };
  return { ...view, onNotice, start };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("useSettingsSave", () => {
  it("says Saved in the window until an edit, with no toast, one save at a time", async () => {
    const { result, onNotice, start } = setup();
    const save = start();
    expect(result.current).toMatchObject({ busy: true, saving: true, saved: false });
    expect(start().work).not.toHaveBeenCalled();

    await save.land({ notice: "USB kept its name." });
    expect(result.current).toMatchObject({
      busy: false,
      saved: true,
      notice: "USB kept its name.",
    });
    expect(onNotice).not.toHaveBeenCalled();

    act(() => result.current.edited());
    expect(result.current).toMatchObject({ saved: false, notice: null });
  });

  it("keeps the reason and the values of a save that failed until an edit", async () => {
    const { result, onNotice, start } = setup();
    await start("typed").fail();
    expect(result.current).toMatchObject({ busy: false, failure: "why", values: "typed" });
    expect(onNotice).not.toHaveBeenCalled();
    act(() => result.current.edited());
    expect(result.current).toMatchObject({ failure: null, values: null });
  });

  it("tells a list toast how it ended when the window closed meanwhile", async () => {
    const { rerender, result, onNotice, start } = setup();
    const quiet = start();
    rerender(CLOSED);
    await quiet.land();
    expect(onNotice).toHaveBeenLastCalledWith("done");

    rerender(NOTES);
    const noted = start();
    rerender(CLOSED);
    await noted.land({ notice: "USB kept its name." });
    expect(onNotice).toHaveBeenLastCalledWith("done USB kept its name.", 8000);

    rerender(NOTES);
    expect(result.current.saved).toBe(false);
    const failed = start("typed");
    rerender(CLOSED);
    await failed.fail();
    expect(onNotice).toHaveBeenLastCalledWith("why");
    // The window opens again on what did not save.
    rerender(NOTES);
    expect(result.current).toMatchObject({ failure: "why", values: "typed" });
  });

  it("shows another window that a save runs, and nothing of what it saves", async () => {
    const { rerender, result, onNotice, start } = setup();
    const save = start();
    rerender({ ...NOTES, windowKey: "work" });
    expect(result.current).toMatchObject({ busy: true, saving: false, values: null });
    await save.land();
    expect(result.current.saved).toBe(false);
    expect(onNotice).toHaveBeenCalledExactlyOnceWith("done");
  });

  it("follows a vault that took its new name while its window stays", async () => {
    const { rerender, result, onNotice, start } = setup();
    const save = start();
    act(() => save.running().rename("work", "renamed"));
    expect(save.running().showing()).toBe(true);
    rerender({ ...NOTES, windowKey: "work" });
    expect(result.current).toMatchObject({ saving: true, values: "renamed" });
    await save.land();
    expect(result.current.saved).toBe(true);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("drops what another data folder was saving", async () => {
    const { rerender, result, onNotice, start } = setup();
    const save = start();
    rerender({ ...NOTES, dataFolderEpoch: 2 });
    expect(save.running().waiting()).toBe(false);
    expect(result.current).toMatchObject({ busy: false, failure: null });
    await save.fail();
    expect(result.current.failure).toBeNull();
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("stops waiting at the limit, and says only the notice of what lands later", async () => {
    vi.useFakeTimers();
    const { result, onNotice, start } = setup();
    const save = start("typed");
    act(() => void vi.advanceTimersByTime(OPERATION_LIMIT_MS));
    expect(result.current).toMatchObject({ busy: false, failure: "timed out", values: "typed" });
    await save.land({ notice: "USB kept its name." });
    expect(result.current).toMatchObject({ failure: "timed out", saved: false });
    expect(onNotice).toHaveBeenCalledExactlyOnceWith("USB kept its name.");
  });

  it("keeps no reason for an error another part of the app tells", async () => {
    const { result, onNotice, start } = setup();
    await start().fail("told");
    expect(result.current).toMatchObject({ busy: false, failure: null });
    expect(onNotice).not.toHaveBeenCalled();
  });
});
