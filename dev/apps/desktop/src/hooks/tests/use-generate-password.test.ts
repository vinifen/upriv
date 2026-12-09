/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useGeneratePassword } from "@upriv/shared/react";

afterEach(cleanup);

describe("useGeneratePassword", () => {
  it("retries when a draw matches avoidPassword or trips vault public text weakness", async () => {
    const generatePassword = vi
      .fn<(length?: number) => Promise<string>>()
      .mockResolvedValueOnce("NotesVault99!AbCdE")
      .mockResolvedValueOnce("same-as-current-pw")
      .mockResolvedValueOnce("Xy9#Km4@Pq7$Wz2&Bv");
    const onGenerated = vi.fn();

    const { result } = renderHook(() =>
      useGeneratePassword({
        vaultSecurity: { generatePassword },
        length: 18,
        vaultText: ["NotesVault"],
        avoidPassword: "same-as-current-pw",
        onGenerated,
      }),
    );

    expect(result.current.available).toBe(true);
    act(() => {
      result.current.generate();
    });

    await waitFor(() => expect(onGenerated).toHaveBeenCalledWith("Xy9#Km4@Pq7$Wz2&Bv"));
    expect(generatePassword).toHaveBeenCalledTimes(3);
    expect(generatePassword).toHaveBeenCalledWith(18);
    expect(result.current.failed).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it("sets failed on RPC error and clears it on clearFailed", async () => {
    const generatePassword = vi.fn(async () => {
      throw new Error("rng error");
    });
    const onGenerated = vi.fn();

    const { result } = renderHook(() =>
      useGeneratePassword({
        vaultSecurity: { generatePassword },
        length: 20,
        onGenerated,
      }),
    );

    act(() => {
      result.current.generate();
    });

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(onGenerated).not.toHaveBeenCalled();

    act(() => {
      result.current.clearFailed();
    });
    expect(result.current.failed).toBe(false);
  });

  it("ignores in-flight results after unmount", async () => {
    let resolveDraw!: (password: string) => void;
    const generatePassword = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveDraw = resolve;
        }),
    );
    const onGenerated = vi.fn();

    const { result, unmount } = renderHook(() =>
      useGeneratePassword({
        vaultSecurity: { generatePassword },
        length: 18,
        onGenerated,
      }),
    );

    act(() => {
      result.current.generate();
    });
    unmount();

    resolveDraw("Xy9#Km4@Pq7$Wz2&Bv");
    await Promise.resolve();
    expect(onGenerated).not.toHaveBeenCalled();
  });
});
