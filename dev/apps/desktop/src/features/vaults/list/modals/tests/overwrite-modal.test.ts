/** @vitest-environment jsdom */
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useOverwrite } from "@upriv/shared/react";
import { overwriteService } from "@/lib/rpc";
import { OverwriteModal } from "../OverwriteModal";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/invoke", () => ({ desktopInvokeRaw: invoke }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("previews multiple dropped originals and needs explicit consent for the destructive request", async () => {
  const notify = vi.fn();
  const jobs = {
    status: vi.fn().mockResolvedValue(null),
    stop: vi.fn(),
    skipBackup: vi.fn(),
    hurry: vi.fn(),
  };
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("upriv", { getPathForFile: (file: File) => "/tmp/" + file.name });
  const confirmation = "sha256:" + "a".repeat(64);
  const report = {
    confirmation,
    entries: 4,
    files: 3,
    bytes: 10,
    names: 0,
    linked: 0,
    upriv: [],
    failures: [],
    removed: 0,
    stopped: false,
    items: [
      { folder: true, bytes: 7 },
      { folder: false, bytes: 3 },
    ],
  };
  invoke.mockResolvedValueOnce(report).mockResolvedValueOnce({ ...report, removed: 3 });
  function Harness() {
    const state = useOverwrite(jobs, overwriteService, (key) => key, notify);
    return state.open
      ? createElement(OverwriteModal, { state })
      : createElement("button", { onClick: state.show }, "show");
  }
  render(createElement(Harness));
  fireEvent.click(screen.getByText("show"));
  // The shell authorizes what is dropped there to be overwritten.
  expect(screen.getByText("chosen_items.drop").closest("[data-overwrite-drop]")).toBeTruthy();
  expect(screen.queryByText("action.cancel")).toBeNull();
  const submit = screen.getByText("overwrite.submit").closest("button")!;
  expect(submit.disabled).toBe(true);
  fireEvent.drop(screen.getByText("chosen_items.drop"), {
    dataTransfer: {
      files: [new File([], "folder"), new File([], "notes")],
      items: [],
      getData: () => "",
    },
  });
  const consent = await screen.findByRole("switch");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0][1].confirmation).toBeUndefined();
  expect(screen.getByText("folder")).toBeTruthy();
  expect(screen.getByText("notes")).toBeTruthy();
  expect(screen.getAllByText("/tmp")).toHaveLength(2);
  fireEvent.click(consent);
  fireEvent.click(screen.getByText("overwrite.submit"));
  await waitFor(() => expect(notify).toHaveBeenCalledWith("overwrite.done"));
  expect(invoke).toHaveBeenLastCalledWith(
    "external_overwrite",
    expect.objectContaining({ paths: ["/tmp/folder", "/tmp/notes"], confirmation }),
  );
});
