/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { parseOverwriteReport, type Original, type OverwriteReport } from "@upriv/shared";
import { useOverwrite } from "@upriv/shared/react";

const report = {
  confirmation: "sha256:" + "a".repeat(64),
  files: 1,
  bytes: 3,
  removed: 0,
  failures: [],
  stopped: false,
  items: [{ folder: false, bytes: 3 }],
};

function setup() {
  const release = vi.fn();
  const pick = vi
    .fn<() => Promise<Original[]>>()
    .mockResolvedValue([{ path: "/doc", label: "doc", release }]);
  const run = vi
    .fn<(job: string, paths: string[], confirmation?: string) => Promise<OverwriteReport>>()
    .mockResolvedValue(report);
  const notify = vi.fn();
  const jobs = {
    status: vi.fn().mockResolvedValue(null),
    stop: vi.fn(),
    hurry: vi.fn(),
    skipBackup: vi.fn(),
  };
  const retain = vi.fn();
  const { result } = renderHook(() =>
    useOverwrite(
      jobs,
      { pick, run, retain },
      (key, args) => (key === "overwrite.retained" ? String(args?.location) : key),
      notify,
    ),
  );
  act(() => result.current.show());
  return { result, run, pick, release, notify, retain };
}

describe("overwriting originals", () => {
  it("measures without writing and resets consent on each selection change", async () => {
    const { result, run, release } = setup();
    await act(() => result.current.pick(false));
    expect(run.mock.calls[0]).toEqual([expect.any(String), ["/doc"]]);
    act(() => result.current.submit());
    expect(run).toHaveBeenCalledOnce();
    act(() => result.current.setConfirmed(true));
    expect(result.current.ready).toBe(true);
    act(() => result.current.remove(0));
    expect(result.current.ready).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });
  it("keeps grants through a background write and reports a partial stop", async () => {
    const { result, run, release, notify } = setup();
    await act(() => result.current.pick(false));
    act(() => result.current.setConfirmed(true));
    let finish!: (report: OverwriteReport) => void;
    run.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    act(() => {
      result.current.submit();
      result.current.submit();
      result.current.close();
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(expect.any(String), ["/doc"], report.confirmation);
    expect(release).not.toHaveBeenCalled();
    await act(async () => finish({ ...report, stopped: true }));
    expect(release).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith("overwrite.stopped");
  });
  it("keeps partial results available without leaking names into notifications", async () => {
    const { result, run, release, notify } = setup();
    await act(() => result.current.pick(true));
    act(() => result.current.setConfirmed(true));
    run.mockResolvedValueOnce({
      ...report,
      failures: [
        { root: 0, relative: "nested/private.txt", folder: false, retained: null },
        { root: 0, relative: "", folder: true, retained: null },
      ],
    });
    await act(async () => {
      result.current.submit();
      result.current.close();
    });
    expect(notify).toHaveBeenCalledWith("overwrite.partial");
    expect(release).toHaveBeenCalledOnce();
    act(() => result.current.show());
    expect(result.current.failures).toEqual(["doc/nested/private.txt", "doc/"]);
    act(() => result.current.close());
    expect(result.current.failures).toEqual([]);
  });
  it("revokes deselected roots before rechecking what remains", async () => {
    const { result, pick, retain } = setup();
    pick.mockResolvedValueOnce([
      { path: "/one", label: "one" },
      { path: "/two", label: "two" },
    ]);
    await act(() => result.current.pick(false));
    expect(retain).toHaveBeenLastCalledWith(["/one", "/two"]);
    await act(async () => result.current.remove(0));
    expect(retain).toHaveBeenLastCalledWith(["/two"]);
    act(() => result.current.close());
    expect(retain).toHaveBeenLastCalledWith([]);
  });
  it("shows the retained location and pages large failure reports", async () => {
    const { result, pick, run } = setup();
    pick.mockResolvedValueOnce([{ path: "/mount/key", label: "primary:Documents/photos" }]);
    await act(() => result.current.pick(true));
    act(() => result.current.setConfirmed(true));
    run.mockResolvedValueOnce({
      ...report,
      files: 51,
      failures: Array.from({ length: 51 }, (_, i) => ({
        root: 0,
        relative: "nested/" + i,
        folder: false,
        retained: i === 0 ? "retained" : null,
      })),
    });
    await act(async () => result.current.submit());
    expect(result.current.failures[0]).toBe(
      "primary:Documents/photos/nested/0 — primary:Documents/photos/nested/retained",
    );
    expect(result.current.failures).toHaveLength(50);
    act(() => result.current.showMoreFailures());
    expect(result.current.failures).toHaveLength(51);
    expect(result.current.moreFailures).toBe(false);
  });
  it("warns about vault loss for an explicitly selected .upriv folder", async () => {
    const { result, pick } = setup();
    pick.mockResolvedValueOnce([{ path: "/copy/.upriv", label: "primary:copy/.upriv" }]);
    await act(() => result.current.pick(true));
    expect(result.current.warning).toBe("overwrite.upriv_warning");
    expect(result.current.ready).toBe(false);
    act(() => result.current.remove(0));
    expect(result.current.warning).toBe("overwrite.warning");
  });
  it("discards a picker answer after close", async () => {
    const { result, run, release } = setup();
    await act(async () => {
      const picked = result.current.pick(true);
      result.current.close();
      await picked;
    });
    expect(run).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it("refuses invalid confirmation and incomplete previews", () => {
    expect(parseOverwriteReport(report, 1)).toEqual(report);
    expect(() =>
      parseOverwriteReport(
        { ...report, failures: [{ root: 1, relative: "", folder: false, retained: null }] },
        1,
      ),
    ).toThrow();
    expect(() => parseOverwriteReport({ ...report, confirmation: "" }, 1)).toThrow();
    expect(() => parseOverwriteReport(report, 2)).toThrow();
  });
});
