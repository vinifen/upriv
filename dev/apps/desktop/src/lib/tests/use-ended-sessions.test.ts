/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EndedVault, VaultListItem } from "@upriv/shared";
import { ENDED_SESSIONS_POLL_MS, useEndedSessions } from "@upriv/shared/react";

const NOTES: EndedVault = { id: "notes", displayName: "Notes" };

function row(id: string, session: VaultListItem["session"]): VaultListItem {
  return { id, displayName: id, session } as VaultListItem;
}

function setup(vaults: VaultListItem[], ready = true) {
  const endedSessions = vi.fn(async (): Promise<EndedVault[]> => []);
  const onEnded = vi.fn();
  const onFailed = vi.fn();
  const service = { endedSessions };
  const hook = renderHook(
    (props: { vaults: VaultListItem[]; ready: boolean }) =>
      useEndedSessions(service, props.ready, props.vaults, { onEnded, onFailed }),
    { initialProps: { vaults, ready } },
  );
  return { endedSessions, onEnded, onFailed, hook };
}

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("useEndedSessions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("asks while a vault is open, and tells what core ended", async () => {
    const { endedSessions, onEnded } = setup([row("notes", "open")]);
    await settle();
    expect(endedSessions).toHaveBeenCalledTimes(1);
    expect(onEnded).not.toHaveBeenCalled();
    endedSessions.mockResolvedValueOnce([NOTES]);
    await settle(ENDED_SESSIONS_POLL_MS);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith([NOTES]);
  });

  it("asks once more when the last open row goes, and then rests", async () => {
    const { endedSessions, onEnded, hook } = setup([row("notes", "closing")]);
    await settle();
    endedSessions.mockResolvedValueOnce([NOTES]);
    hook.rerender({ vaults: [row("notes", "recovery")], ready: true });
    await settle();
    expect(onEnded).toHaveBeenCalledExactlyOnceWith([NOTES]);
    await settle(ENDED_SESSIONS_POLL_MS * 3);
    expect(endedSessions).toHaveBeenCalledTimes(2);
  });

  it("never asks before a data folder is in use, nor tells a failure after it went", async () => {
    const { endedSessions, onFailed, hook } = setup([row("notes", "open")], false);
    await settle(ENDED_SESSIONS_POLL_MS * 2);
    act(() => hook.result.current());
    expect(endedSessions).not.toHaveBeenCalled();

    const lost = new Error("lost");
    endedSessions.mockRejectedValueOnce(lost);
    hook.rerender({ vaults: [row("notes", "open")], ready: true });
    await settle();
    expect(onFailed).toHaveBeenCalledExactlyOnceWith(lost);
    endedSessions.mockRejectedValueOnce(lost);
    act(() => hook.result.current());
    hook.rerender({ vaults: [row("notes", "open")], ready: false });
    await settle(ENDED_SESSIONS_POLL_MS * 2);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it("asks again right after an answer it was asked over, and never twice at once", async () => {
    const { endedSessions, onEnded, hook } = setup([row("notes", "open")]);
    await settle();
    let answer: (vaults: EndedVault[]) => void = () => {};
    endedSessions.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    act(() => hook.result.current());
    act(() => hook.result.current());
    act(() => hook.result.current());
    expect(endedSessions).toHaveBeenCalledTimes(2);
    endedSessions.mockResolvedValueOnce([NOTES]);
    await act(async () => answer([]));
    await settle();
    expect(endedSessions).toHaveBeenCalledTimes(3);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith([NOTES]);
  });
});
