import { describe, expect, it } from "vitest";
import { dataFolderGate, DATA_FOLDER_CHOICE_GATE_IDLE } from "../dataFolderIntent";

const ok = (content: "valid" | "unrecognized" | "empty" | "unreadable" | "deleting") => ({
  state: "ok" as const,
  content,
  details: null,
});

describe("dataFolderGate", () => {
  it("needs nothing when only the list changed", () => {
    expect(dataFolderGate({ switching: false, status: null })).toEqual(
      DATA_FOLDER_CHOICE_GATE_IDLE,
    );
  });

  it("waits without attention while the check runs", () => {
    expect(dataFolderGate({ switching: true, status: null })).toMatchObject({
      blocksPrimary: true,
      attention: false,
    });
  });

  it("waits with attention for a folder that does not answer", () => {
    const gate = dataFolderGate({
      switching: true,
      status: { state: "missing", content: null, details: null },
    });
    expect(gate).toMatchObject({ blocksPrimary: true, attention: true });
    expect(gate.problem).toBe("folder_list.status.missing");
  });

  it("waits with attention for a .upriv that is not a folder, as for one that cannot be read", () => {
    expect(dataFolderGate({ switching: true, status: ok("unrecognized") })).toEqual({
      blocksPrimary: true,
      attention: true,
      problem: "modal.data_folder_setup.error_unrecognized",
    });
    expect(dataFolderGate({ switching: true, status: ok("unreadable") })).toEqual({
      blocksPrimary: true,
      attention: true,
      problem: "modal.data_folder_setup.error_io",
    });
    expect(dataFolderGate({ switching: true, status: ok("deleting") })).toEqual({
      blocksPrimary: true,
      attention: true,
      problem: "modal.data_folder_setup.error_deleting",
    });
  });

  it("notes that an empty folder gets a data folder", () => {
    expect(dataFolderGate({ switching: true, status: ok("empty") })).toMatchObject({
      blocksPrimary: false,
      confirmNotes: ["modal.data_folder_gate.continue_confirm_note.create"],
    });
    expect(
      dataFolderGate({ switching: true, status: ok("empty"), primaryAction: "apply" }).confirmNotes,
    ).toEqual(["modal.data_folder.apply_confirm_note.create"]);
    expect(dataFolderGate({ switching: true, status: ok("valid") })).toEqual(
      DATA_FOLDER_CHOICE_GATE_IDLE,
    );
  });
});
