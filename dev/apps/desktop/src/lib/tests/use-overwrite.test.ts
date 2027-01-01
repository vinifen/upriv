/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  parseOverwriteReport,
  RpcError,
  type Original,
  type OverwriteFailure,
  type OverwriteReport,
} from "@upriv/shared";
import { useOverwrite } from "@upriv/shared/react";

const report: OverwriteReport = {
  confirmation: "sha256:" + "a".repeat(64),
  entries: 1,
  files: 1,
  bytes: 3,
  names: 0,
  linked: 0,
  removed: 0,
  failures: [],
  upriv: [],
  stopped: false,
  items: [{ folder: false, bytes: 3 }],
};

function stays(relative: string, more: Partial<OverwriteFailure> = {}): OverwriteFailure {
  return { root: 0, relative, folder: false, retained: null, reason: "permission", ...more };
}

function setup() {
  const release = vi.fn();
  const pick = vi
    .fn<() => Promise<Original[]>>()
    .mockResolvedValue([{ path: "/doc", label: "doc", kind: "file", release }]);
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
    await act(() => result.current.pick("file"));
    expect(run.mock.calls[0]).toEqual([expect.any(String), ["/doc"]]);
    act(() => result.current.submit());
    expect(run).toHaveBeenCalledOnce();
    act(() => result.current.setConfirmed(true));
    expect(result.current.ready).toBe(true);
    act(() => result.current.remove(0));
    expect(result.current.ready).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });
  it("lists each original once, with its kind and size once the check measured it", async () => {
    const { result, pick, run } = setup();
    let answer!: (report: OverwriteReport) => void;
    run.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const again = vi.fn();
    pick.mockResolvedValueOnce([
      { path: "/home/a/Photos", label: "/home/a/Photos", kind: "file" },
      { path: "/mount/k2", label: "primary:Download/b.pdf", kind: "file" },
      { path: "/mount/k3", label: "primary:Download/b.pdf", kind: "file", release: again },
    ]);
    let picked!: Promise<void>;
    act(() => {
      picked = result.current.pick("file");
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(again).toHaveBeenCalledOnce();
    expect(result.current.rows).toEqual([
      { key: "/home/a/Photos", name: "Photos", place: "/home/a", kind: "file" },
      { key: "/mount/k2", name: "b.pdf", place: "Download", kind: "file" },
    ]);
    const items = [
      { folder: true, bytes: 7_000 },
      { folder: false, bytes: 3_000 },
    ];
    await act(async () => {
      answer({ ...report, items });
      await picked;
    });
    expect(result.current.rows.map(({ kind, detail }) => [kind, detail])).toEqual([
      ["folder", "7.0 kB"],
      ["file", "3.0 kB"],
    ]);
  });
  it("keeps grants through a background write and reports a partial stop", async () => {
    const { result, run, release, notify } = setup();
    await act(() => result.current.pick("file"));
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
    await act(() => result.current.pick("folder"));
    act(() => result.current.setConfirmed(true));
    run.mockResolvedValueOnce({
      ...report,
      failures: [stays("nested/private.txt"), stays("", { folder: true, reason: "in_use" })],
    });
    await act(async () => {
      result.current.submit();
      result.current.close();
    });
    expect(notify).toHaveBeenCalledWith("overwrite.partial");
    expect(release).toHaveBeenCalledOnce();
    act(() => result.current.show());
    expect(result.current.failures).toEqual([
      "doc/nested/private.txt — overwrite.reason.permission",
      "doc/ — overwrite.reason.in_use",
    ]);
    act(() => result.current.close());
    expect(result.current.failures).toEqual([]);
  });
  it("revokes deselected roots before rechecking what remains", async () => {
    const { result, pick, retain } = setup();
    pick.mockResolvedValueOnce([
      { path: "/one", label: "one", kind: "file" },
      { path: "/two", label: "two", kind: "file" },
    ]);
    await act(() => result.current.pick("file"));
    expect(retain).toHaveBeenLastCalledWith(["/one", "/two"]);
    await act(async () => result.current.remove(0));
    expect(retain).toHaveBeenLastCalledWith(["/two"]);
    act(() => result.current.close());
    expect(retain).toHaveBeenLastCalledWith([]);
  });
  it("shows the retained location and pages large failure reports", async () => {
    const { result, pick, run } = setup();
    pick.mockResolvedValueOnce([
      { path: "/mount/key", label: "primary:Documents/photos", kind: "file" },
    ]);
    await act(() => result.current.pick("folder"));
    act(() => result.current.setConfirmed(true));
    run.mockResolvedValueOnce({
      ...report,
      files: 51,
      failures: Array.from({ length: 51 }, (_, i) =>
        stays("nested/" + i, { retained: i === 0 ? "retained" : null }),
      ),
    });
    await act(async () => result.current.submit());
    expect(result.current.failures[0]).toBe(
      "primary:Documents/photos/nested/0 — overwrite.reason.permission. " +
        "primary:Documents/photos/nested/retained",
    );
    expect(result.current.failures).toHaveLength(50);
    act(() => result.current.showMoreFailures());
    expect(result.current.failures).toHaveLength(51);
    expect(result.current.moreFailures).toBe(false);
  });
  it("warns about vault loss and names each place the selection holds", async () => {
    const { result, run } = setup();
    run.mockResolvedValueOnce({
      ...report,
      upriv: [
        { root: 0, relative: "old/.upriv" },
        { root: 0, relative: "old/upriv-backups" },
      ],
    });
    await act(() => result.current.pick("folder"));
    expect(result.current.warning).toBe("overwrite.upriv_warning");
    expect(result.current.places).toEqual(["doc/old/.upriv", "doc/old/upriv-backups"]);
    expect(result.current.ready).toBe(false);
    act(() => result.current.remove(0));
    expect(result.current.warning).toBe("overwrite.warning");
    expect(result.current.places).toEqual([]);
  });
  it("names what stays after the check and still takes consent for the rest", async () => {
    const { result, run } = setup();
    run.mockResolvedValueOnce({ ...report, names: 2, linked: 1, failures: [stays("kept")] });
    await act(() => result.current.pick("folder"));
    expect(result.current.error).toBe("overwrite.blocked");
    expect(result.current.failures).toEqual(["doc/kept — overwrite.reason.permission"]);
    expect(result.current.notes).toEqual(["overwrite.names", "overwrite.linked"]);
    expect(result.current.canRetry).toBe(true);
    act(() => result.current.setConfirmed(true));
    expect(result.current.ready).toBe(true);
  });
  it("takes no consent when nothing can go", async () => {
    const { result, run } = setup();
    run.mockResolvedValueOnce({ ...report, entries: 0, files: 0, failures: [stays("")] });
    await act(() => result.current.pick("file"));
    act(() => result.current.setConfirmed(true));
    expect(result.current.error).toBe("overwrite.blocked_all");
    expect(result.current.confirmable).toBe(false);
    expect(result.current.ready).toBe(false);
    expect(result.current.canRetry).toBe(true);
  });
  it.each([
    ["overwrite_changed", "overwrite.changed"],
    ["data_folder_exporting", "error.data_folder_exporting"],
    ["io_error", "overwrite.failed"],
  ])("says why a pass did not start: %s", async (code, text) => {
    const { result, run } = setup();
    await act(() => result.current.pick("file"));
    act(() => result.current.setConfirmed(true));
    run.mockRejectedValueOnce(new RpcError(code, code));
    await act(async () => result.current.submit());
    expect(result.current.error).toBe(text);
    expect(result.current.canRetry).toBe(true);
  });
  it("names what the picker gave no access to and checks the rest", async () => {
    const { result, pick, run } = setup();
    pick.mockResolvedValueOnce([
      { path: "", label: "photo.jpg", kind: "file" },
      { path: "/doc", label: "doc", kind: "file" },
    ]);
    await act(() => result.current.pick("file"));
    expect(run.mock.calls[0]![1]).toEqual(["/doc"]);
    expect(result.current.notes).toEqual(["overwrite.not_added"]);
    pick.mockResolvedValueOnce([{ path: "", label: "photo.jpg", kind: "file" }]);
    await act(() => result.current.pick("file"));
    expect(run).toHaveBeenCalledOnce();
    expect(result.current.rows).toHaveLength(1);
    act(() => result.current.close());
    expect(result.current.notes).toEqual([]);
  });
  it("discards a picker answer after close", async () => {
    const { result, run, release } = setup();
    await act(async () => {
      const picked = result.current.pick("folder");
      result.current.close();
      await picked;
    });
    expect(run).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it("refuses invalid confirmation and incomplete previews", () => {
    expect(parseOverwriteReport(report, 1)).toEqual(report);
    expect(() =>
      parseOverwriteReport({ ...report, failures: [stays("", { root: 1 })] }, 1),
    ).toThrow();
    expect(() =>
      parseOverwriteReport({ ...report, failures: [{ ...stays(""), reason: "protected" }] }, 1),
    ).toThrow();
    expect(() =>
      parseOverwriteReport({ ...report, upriv: [{ root: 1, relative: "" }] }, 1),
    ).toThrow();
    expect(() => parseOverwriteReport({ ...report, confirmation: "" }, 1)).toThrow();
    expect(() => parseOverwriteReport(report, 2)).toThrow();
  });
});
