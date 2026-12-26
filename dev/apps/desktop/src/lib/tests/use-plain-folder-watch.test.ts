/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  VAULT_ERROR_CODES,
  type PlainFolderStatus,
  type VaultListItem,
} from "@upriv/shared";
import { PLAIN_FOLDER_POLL_MS, usePlainFolderWatch } from "@upriv/shared/react";

function row(id: string, patch: Partial<VaultListItem> = {}): VaultListItem {
  return {
    id,
    displayName: id.toUpperCase(),
    session: "open",
    storageMode: "plain_text",
    ...patch,
  } as VaultListItem;
}

const NONE = { count: 0, paths: [] };
const QUIET: PlainFolderStatus = { removed: NONE, shrunk: NONE, missing: false };
const removed = (count: number): PlainFolderStatus => ({
  ...QUIET,
  removed: { count, paths: ["a.txt"] },
});
const MISSING: PlainFolderStatus = { ...QUIET, missing: true };

function setup(vaults: VaultListItem[]) {
  const answers: Record<string, PlainFolderStatus> = {};
  const status = vi.fn(async (id: string) => answers[id] ?? QUIET);
  const answer = vi.fn(async (_id: string, _apply: boolean): Promise<void> => undefined);
  const onMissing = vi.fn();
  const onUnanswerable = vi.fn();
  const hook = renderHook(
    (props: { vaults: VaultListItem[] }) =>
      usePlainFolderWatch(props.vaults, { status, answer, onMissing, onUnanswerable }),
    { initialProps: { vaults } },
  );
  return { answers, status, answer, onMissing, onUnanswerable, hook };
}

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const check = () => settle(PLAIN_FOLDER_POLL_MS);

describe("usePlainFolderWatch", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("asks only about open plain-text vaults", async () => {
    const { status } = setup([
      row("a"),
      row("b", { storageMode: "encrypted" }),
      row("c", { session: null }),
    ]);
    await check();
    expect(status.mock.calls).toEqual([["a"]]);
  });

  it("asks about one vault at a time, in the order they came up", async () => {
    const { answers, answer, hook } = setup([row("a"), row("b")]);
    answers.b = removed(3);
    await check();
    expect(hook.result.current.question).toMatchObject({ vaultName: "B", removed: { count: 3 } });
    answers.a = removed(9);
    answers.b = removed(4);
    await check();
    expect(hook.result.current.question).toMatchObject({ vaultId: "b", removed: { count: 4 } });

    act(() => hook.result.current.apply());
    await settle();
    expect(answer).toHaveBeenCalledExactlyOnceWith("b", true);
    expect(hook.result.current.question?.vaultId).toBe("a");
    act(() => hook.result.current.close());
    await settle();
    expect(answer).toHaveBeenLastCalledWith("a", false);
    expect(hook.result.current.question).toBeNull();
  });

  it("takes one answer at a time, and no check from before it brings the question back", async () => {
    const { answers, status, answer, hook } = setup([row("a")]);
    answers.a = removed(3);
    await check();
    let late: (status: PlainFolderStatus) => void = () => {};
    status.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)));
    await check();
    act(() => {
      hook.result.current.restore();
      hook.result.current.apply();
    });
    expect(hook.result.current.question?.submitting).toBe(true);
    await settle();
    expect(answer).toHaveBeenCalledExactlyOnceWith("a", false);
    late(removed(3));
    await settle();
    expect(hook.result.current.question).toBeNull();
  });

  it("keeps the question with why an answer failed, and lets the person leave it", async () => {
    const { answers, answer, hook } = setup([row("a")]);
    answers.a = removed(3);
    await check();
    const failure = new RpcError("io_error", "x");
    answer.mockRejectedValueOnce(failure);
    act(() => hook.result.current.restore());
    await settle();
    expect(hook.result.current.question).toMatchObject({ submitting: false, error: failure });
    act(() => hook.result.current.close());
    await settle();
    expect(hook.result.current.question).toBeNull();
    expect(answer).toHaveBeenCalledTimes(1);
    await check();
    expect(hook.result.current.question).toMatchObject({ vaultId: "a", error: null });
  });

  it("drops the question once the folder is lost, and says why", async () => {
    const { answers, answer, onUnanswerable, hook } = setup([row("a")]);
    answers.a = removed(3);
    await check();
    const lost = new RpcError(VAULT_ERROR_CODES.PLAIN_FOLDER_LOST, "lost");
    answer.mockRejectedValueOnce(lost);
    act(() => hook.result.current.apply());
    await settle();
    expect(hook.result.current.question).toBeNull();
    expect(onUnanswerable).toHaveBeenCalledExactlyOnceWith(lost);
  });

  it("tells once for each unlock that a folder went away", async () => {
    const { answers, onMissing, hook } = setup([row("a")]);
    answers.a = removed(3);
    await check();
    answers.a = MISSING;
    await check();
    await check();
    expect(hook.result.current.question).toBeNull();
    expect(onMissing).toHaveBeenCalledExactlyOnceWith("A");

    hook.rerender({ vaults: [row("a", { session: null })] });
    hook.rerender({ vaults: [row("a")] });
    await check();
    expect(onMissing).toHaveBeenCalledTimes(2);
  });

  it("drops the question of a vault that closes", async () => {
    const { answers, status, hook } = setup([row("a")]);
    answers.a = removed(3);
    await check();
    hook.rerender({ vaults: [row("a", { session: "closing" })] });
    expect(hook.result.current.question).toBeNull();
    await check();
    expect(status).toHaveBeenCalledTimes(1);
  });
});
