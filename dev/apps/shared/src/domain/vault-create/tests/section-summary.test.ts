import { describe, expect, it } from "vitest";
import {
  createVaultFirstSectionWith,
  createVaultSectionHas,
  createVaultSectionSummary,
  type CreateVaultDraft,
} from "..";
import type { CreateVaultSectionId, CreateVaultValidationCode } from "..";
import en from "../../../../locales/en.json";
import { catalogTranslator } from "../../../i18n/translator";
import type { VaultGroup } from "../../vault-groups";
import { createVaultDraftFixture } from "./fixtures";

const t = catalogTranslator(en);
const WORK = { id: "work", displayName: "Work", hidden: false } as VaultGroup;
const SECRET = { id: "secret", displayName: "Secret", hidden: true } as VaultGroup;

function summary(
  section: CreateVaultSectionId,
  overrides: Partial<CreateVaultDraft> = {},
  codes: {
    problems?: readonly CreateVaultValidationCode[];
    errors?: readonly CreateVaultValidationCode[];
  } = {},
) {
  return createVaultSectionSummary(section, createVaultDraftFixture([], overrides), {
    problems: codes.problems ?? [],
    errors: codes.errors ?? [],
    groups: [WORK, SECRET],
    locale: "en",
    t,
  });
}

const text = (section: CreateVaultSectionId, overrides: Partial<CreateVaultDraft> = {}) =>
  summary(section, overrides)?.text;

describe("createVaultSectionSummary", () => {
  it("says the defaults of a new vault", () => {
    expect(text("kdf")).toBe("256 MiB, 8 passes");
    expect(text("backup")).toBe("Keeps the last 2");
    expect(text("auto_close")).toBe("Off");
    expect(text("clipboard")).toBe("After 2 min (and on lock)");
    expect(text("list")).toBe("Shown in the list");
    expect(text("file_manager")).toBe("Asks for confirmation");
    expect(text("storage")).toBe("Encrypted directory");
    expect(text("unlocked_folder")).toBe("As App settings");
    expect(text("privacy")).toBe("Overwrite the keys · Sizes hidden");
  });

  it("says whether the vault shows, and the group it joins decides", () => {
    expect(text("list", { hidden: true })).toBe("Hidden from the list");
    expect(text("list", { groupMode: "create", groupName: " Trips " })).toBe(
      "Trips · Shown in the list",
    );
    expect(text("list", { groupMode: "existing", groupId: "secret" })).toBe(
      "Secret · Hidden from the list",
    );
    expect(text("list", { groupMode: "existing", groupId: "work", hidden: true })).toBe(
      "Work · Shown in the list",
    );
  });

  it("says what the file manager asks", () => {
    const { file_manager } = createVaultDraftFixture();
    const one = { ...file_manager, confirm_delete: false };
    expect(text("file_manager", { file_manager: one })).toBe("Asks for one of the two");
    const none = { confirm_delete: false, confirm_suspicious_links: false };
    expect(text("file_manager", { file_manager: { ...file_manager, ...none } })).toBe(
      "Asks nothing",
    );
  });

  it("follows the choices", () => {
    const { backup, auto_close, clipboard, unlocked_folder } = createVaultDraftFixture();
    expect(text("backup", { backup: { ...backup, enabled: false } })).toBe("Off");
    expect(text("backup", { backup: { ...backup, keep_last: 1 } })).toBe("Keeps the last one");
    expect(text("backup", { backup: { ...backup, keep_last: 5 } })).toBe("Keeps the last 5");
    expect(text("backup", { backup: { ...backup, retention: "keep_all" } })).toBe(
      "Keeps every backup",
    );
    expect(text("auto_close", { auto_close: { ...auto_close, enabled: true } })).toBe(
      "After 15 min idle",
    );
    expect(text("clipboard", { clipboard: { ...clipboard, enabled: false } })).toBe("On lock only");
    // A plain-text vault always writes to its folder, whatever the switch says.
    expect(
      text("unlocked_folder", {
        storage: { mode: "plain_text", plain_files: "chosen" },
        unlocked_folder: { ...unlocked_folder, when_encrypted: "off" },
      }),
    ).toBe("On");
  });

  it("shows the effort a copied vault keeps, and no effort while it is not known", () => {
    const copied: Partial<CreateVaultDraft> = {
      source: "import",
      importFileName: "Notes-upriv.zip",
      importFilePath: "/tmp/Notes-upriv.zip",
      importLayout: "store",
    };
    expect(summary("kdf", copied)).toBeNull();
    expect(text("kdf", { ...copied, archiveKdf: { memoryMib: 1024, passes: 4 } })).toBe(
      "1 GiB, 4 passes",
    );
  });

  it("waits for a .7z's password test, but for the group", () => {
    const sevenZip: Partial<CreateVaultDraft> = {
      source: "import",
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
    };
    expect(text("kdf", sevenZip)).toBe("Waiting");
    expect(text("backup", sevenZip)).toBe("Waiting");
    expect(text("list", sevenZip)).toBe("Waiting");
    expect(text("list", { ...sevenZip, groupMode: "existing", groupId: "work" })).toBe("Work");
    expect(text("backup", { ...sevenZip, archivePasswordValidated: true })).toBe(
      "Keeps the last 2",
    );
  });

  it("puts a problem before the choice, as an error once it shows", () => {
    const problems = ["backup_folder_row_invalid"] as const;
    expect(summary("backup", {}, { problems })).toEqual({ text: "Incomplete", tone: "neutral" });
    expect(summary("backup", {}, { problems, errors: problems })).toEqual({
      text: "Needs fix",
      tone: "error",
    });
    expect(summary("clipboard", {}, { problems, errors: problems })?.tone).toBe("neutral");
  });
});

describe("createVaultSectionHas", () => {
  it("finds each problem in its own section", () => {
    expect(createVaultSectionHas("list", ["group_missing"])).toBe(true);
    expect(createVaultSectionHas("list", ["group_name_invalid"])).toBe(true);
    expect(createVaultSectionHas("list", ["empty"])).toBe(false);
    expect(createVaultSectionHas("unlocked_folder", ["unlocked_folder_unchosen"])).toBe(true);
    expect(createVaultSectionHas("kdf", ["password_empty"])).toBe(false);
  });
});

describe("createVaultFirstSectionWith", () => {
  it("finds the section highest on the screen, whatever the order of the problems", () => {
    expect(createVaultFirstSectionWith(["group_missing", "backup_folder_row_invalid"])).toBe(
      "backup",
    );
    expect(createVaultFirstSectionWith(["group_missing"])).toBe("list");
    expect(createVaultFirstSectionWith(["password_empty"])).toBeUndefined();
  });
});
