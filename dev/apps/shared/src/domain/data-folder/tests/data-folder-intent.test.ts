import { describe, expect, it } from "vitest";
import { dataFolderGate, DATA_FOLDER_CHOICE_GATE_IDLE } from "../dataFolderIntent";

const ok = (content: "valid" | "unrecognized" | "empty" | "unreadable" | "deleting") => ({
  state: "ok" as const,
  content,
  details: null,
});

describe("dataFolderGate", () => {
  it("needs nothing when only the list changed", () => {
    expect(dataFolderGate({ switching: false, status: null, folder: null })).toEqual(
      DATA_FOLDER_CHOICE_GATE_IDLE,
    );
  });

  it("waits without attention while the check runs", () => {
    expect(dataFolderGate({ switching: true, status: null, folder: null })).toMatchObject({
      blocksPrimary: true,
      attention: false,
    });
  });

  it("waits with attention for a folder that does not answer", () => {
    const gate = dataFolderGate({
      switching: true,
      status: { state: "missing", content: null, details: null },
      folder: null,
    });
    expect(gate).toMatchObject({ blocksPrimary: true, attention: true });
    expect(gate.problem).toBe("folder_list.status.missing");
  });

  it("lets the list save while the first folder is away and another data folder is in use", () => {
    const status = { state: "not_responding" as const, content: null, details: null };
    const folder = "/mnt/usb/Upriv";
    const base = { switching: true, status, folder, primaryAction: "apply" as const };
    expect(dataFolderGate({ ...base, mayWait: true })).toEqual({
      blocksPrimary: false,
      attention: false,
      confirmNotes: [{ key: "modal.data_folder.apply_confirm_note.away", params: { folder } }],
    });
    // One that answers and refuses is no drive to wait for.
    const refused = { ...status, state: "no_permission" as const };
    expect(dataFolderGate({ ...base, status: refused, mayWait: true }).blocksPrimary).toBe(true);
  });

  it("never says a phone's Default is new, since it reads as empty until Documents is confirmed", () => {
    const base = { switching: true, status: ok("empty"), folder: "Documents/Upriv" };
    for (const [primaryAction, key] of [
      ["continue", "modal.data_folder_gate.continue_confirm_note.phone_default"],
      ["apply", "modal.data_folder.apply_confirm_note.phone_default"],
    ] as const) {
      expect(dataFolderGate({ ...base, primaryAction, phoneDefault: true }).confirmNotes).toEqual([
        { key, params: { folder: "Documents/Upriv" } },
      ]);
    }
  });

  it("makes a data folder where the person says the last one is gone for good", () => {
    const status = { state: "upriv_folder_gone" as const, content: null, details: null };
    const folder = "/mnt/usb/Upriv";
    expect(dataFolderGate({ switching: true, status, folder }).problem).toBe(
      "folder_list.status.upriv_folder_gone",
    );
    expect(dataFolderGate({ switching: true, status, folder, startsOver: true })).toMatchObject({
      blocksPrimary: false,
      confirmNotes: [
        { key: "modal.data_folder_gate.continue_confirm_note.create", params: { folder } },
      ],
    });
  });

  it("waits with attention for a .upriv that is not a folder, as for one that cannot be read", () => {
    expect(dataFolderGate({ switching: true, status: ok("unrecognized"), folder: null })).toEqual({
      blocksPrimary: true,
      attention: true,
      problem: "modal.data_folder_setup.error_unrecognized",
    });
    expect(dataFolderGate({ switching: true, status: ok("unreadable"), folder: null })).toEqual({
      blocksPrimary: true,
      attention: true,
      problem: "modal.data_folder_setup.error_io",
    });
    expect(dataFolderGate({ switching: true, status: ok("deleting"), folder: null })).toEqual({
      blocksPrimary: true,
      attention: true,
      problem: "modal.data_folder_setup.error_deleting",
    });
  });

  it("notes the folder that gets a data folder, and one Upriv makes for it", () => {
    const folder = "/mnt/usb/Upriv";
    expect(dataFolderGate({ switching: true, status: ok("empty"), folder })).toMatchObject({
      blocksPrimary: false,
      confirmNotes: [
        { key: "modal.data_folder_gate.continue_confirm_note.create", params: { folder } },
      ],
    });
    expect(
      dataFolderGate({ switching: true, status: ok("empty"), folder, primaryAction: "apply" })
        .confirmNotes,
    ).toEqual([{ key: "modal.data_folder.apply_confirm_note.create", params: { folder } }]);
    const made = { ...ok("empty"), lands: { inside: "Upriv", newFolder: true, others: 0 } };
    expect(dataFolderGate({ switching: true, status: made, folder }).confirmNotes).toEqual([
      { key: "modal.data_folder_gate.continue_confirm_note.create_folder", params: { folder } },
    ]);
    expect(
      dataFolderGate({ switching: true, status: made, folder, primaryAction: "apply" })
        .confirmNotes,
    ).toEqual([{ key: "modal.data_folder.apply_confirm_note.create_folder", params: { folder } }]);
  });

  it("applies a valid folder directly and confirms a cloud folder", () => {
    const valid = { switching: true, status: ok("valid"), folder: "/mnt/usb/Upriv" };
    expect(dataFolderGate(valid)).toEqual(DATA_FOLDER_CHOICE_GATE_IDLE);
    expect(dataFolderGate({ ...valid, primaryAction: "apply" })).toEqual(
      DATA_FOLDER_CHOICE_GATE_IDLE,
    );
    expect(
      dataFolderGate({
        ...valid,
        status: { ...valid.status, class: "cloud" },
        primaryAction: "apply",
      }),
    ).toEqual({
      blocksPrimary: false,
      attention: false,
      confirmNotes: [
        { key: "modal.data_folder.apply_confirm_note.open", params: { folder: "/mnt/usb/Upriv" } },
      ],
    });
  });
});
