/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVaultSearch } from "@upriv/shared/react";

interface Props {
  epoch: number;
  saved: string;
  keep: boolean;
}

/** The search as the settings context holds it, with every save recorded. */
function show(initialProps: Props) {
  const generation = { current: 1 };
  const save = vi.fn(async (_search: string, _ticket: number) => true);
  const hook = renderHook(
    ({ epoch, saved, keep }: Props) => useVaultSearch({ epoch, saved, keep, save, generation }),
    { initialProps },
  );
  const wait = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  return { ...hook, save, generation, wait };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useVaultSearch", () => {
  it("starts from the search the settings keep, and from none while Keep is off", () => {
    expect(show({ epoch: 1, saved: "notes", keep: true }).result.current.listSearch).toBe("notes");
    expect(show({ epoch: 1, saved: "", keep: false }).result.current.listSearch).toBe("");
  });

  it("saves a change once typing pauses, under the load it was typed in", () => {
    const { result, save, wait } = show({ epoch: 1, saved: "", keep: true });
    act(() => result.current.setListSearch("no"));
    act(() => result.current.setListSearch("notes"));
    wait(399);
    expect(save).not.toHaveBeenCalled();
    wait(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("notes", 1);
    expect(result.current.listSearch).toBe("notes");
  });

  it("saves nothing while Keep is off, and the search lasts for the session", () => {
    const { result, save, wait } = show({ epoch: 1, saved: "", keep: false });
    act(() => result.current.setListSearch("private"));
    wait(1_000);
    act(() => result.current.flushListSearch());
    expect(save).not.toHaveBeenCalled();
    expect(result.current.listSearch).toBe("private");
  });

  it("keeps the restored search on screen when Keep is turned off and the saved one empties", () => {
    const { result, rerender, save, wait } = show({ epoch: 1, saved: "notes", keep: true });
    rerender({ epoch: 1, saved: "", keep: false });
    expect(result.current.listSearch).toBe("notes");
    wait(1_000);
    expect(save).not.toHaveBeenCalled();
  });

  it("drops a save still waiting for its pause when Keep is turned off", () => {
    const { result, rerender, save, wait } = show({ epoch: 1, saved: "", keep: true });
    act(() => result.current.setListSearch("draft"));
    wait(300);
    rerender({ epoch: 1, saved: "", keep: false });
    wait(1_000);
    act(() => result.current.flushListSearch());
    expect(save).not.toHaveBeenCalled();
    expect(result.current.listSearch).toBe("draft");
  });

  it("saves the search on screen at the next pause once Keep is turned on again", () => {
    const { result, rerender, save, wait } = show({ epoch: 1, saved: "", keep: false });
    act(() => result.current.setListSearch("again"));
    rerender({ epoch: 1, saved: "", keep: true });
    wait(400);
    expect(save).toHaveBeenCalledWith("again", 1);
  });

  it("saves at once when the list screen goes, and not again after the pause", () => {
    const { result, save, wait } = show({ epoch: 1, saved: "", keep: true });
    act(() => result.current.setListSearch("leaving"));
    act(() => result.current.flushListSearch());
    expect(save).toHaveBeenCalledWith("leaving", 1);
    wait(1_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("writes nothing once the saved search already holds it", () => {
    const { result, save, wait } = show({ epoch: 1, saved: "notes", keep: true });
    // A control character is dropped before the save, so the text matches.
    act(() => result.current.setListSearch("no\u0007tes"));
    wait(1_000);
    expect(save).not.toHaveBeenCalled();
  });

  it("drops what was typed in a data folder left for another, with its waiting save", () => {
    const { result, rerender, save, wait } = show({ epoch: 1, saved: "a", keep: true });
    act(() => result.current.setListSearch("typed in A"));
    rerender({ epoch: 2, saved: "b", keep: true });
    expect(result.current.listSearch).toBe("b");
    wait(1_000);
    act(() => result.current.flushListSearch());
    expect(save).not.toHaveBeenCalled();
  });

  it("sends no save once a lost data folder or a newer load overtook it", () => {
    const { result, save, generation, wait } = show({ epoch: 1, saved: "", keep: true });
    act(() => result.current.setListSearch("lost"));
    generation.current += 1;
    act(() => result.current.flushListSearch());
    wait(1_000);
    expect(save).not.toHaveBeenCalled();
  });

  it("shows the search the data folder keeps after it comes back", () => {
    const { result, rerender } = show({ epoch: 1, saved: "notes", keep: true });
    act(() => result.current.setListSearch("unsaved"));
    rerender({ epoch: 2, saved: "notes", keep: true });
    expect(result.current.listSearch).toBe("notes");
  });
});
