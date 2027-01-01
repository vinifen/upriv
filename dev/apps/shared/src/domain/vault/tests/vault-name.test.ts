import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../constants";
import { VAULT_ERROR_CODES } from "../errors/codes";
import {
  backupVaultName,
  freeVaultName,
  parseTakenVaultName,
  validateVaultName,
  vaultNameHolder,
  vaultNameMessage,
  vaultNamesTaken,
  vaultNameTakenMessage,
  vaultRenameMessage,
  type TakenVaultName,
} from "../vaultName";
import { vaultIdOf } from "../vaultId";

/** The names of vaults called `names`. */
const vaults = (...names: string[]): TakenVaultName[] =>
  vaultNamesTaken(names.map((displayName) => ({ id: vaultIdOf(displayName), displayName })));

const BACKUPS_FOLDER: TakenVaultName = { id: "work", reason: "backups_folder" };

const LAPTOP = "7de42a7d4e1b8c6f0a2d4e6f8a1b3c5d";

/** The folder of the backups of the vault Trip, renamed from Work, that waits for its new name. */
const WAITING_FOLDER = {
  id: "work",
  reason: "waiting_backups",
  vault: "Trip",
  folder: "/usb/upriv-backups/work",
  why: "away",
  device: null,
} as const satisfies TakenVaultName;

describe("parseTakenVaultName", () => {
  it("reads what core answers", () => {
    const vault = { id: "work", reason: "vault", vault: "Work" };
    expect(parseTakenVaultName(vault)).toEqual(vault);
    expect(parseTakenVaultName({ id: "work", reason: "backups_folder" })).toEqual(BACKUPS_FOLDER);
    expect(parseTakenVaultName(WAITING_FOLDER)).toEqual(WAITING_FOLDER);
    const onLaptop = {
      ...WAITING_FOLDER,
      why: "other_device",
      device: { id: LAPTOP, system: "windows" },
    };
    expect(parseTakenVaultName(onLaptop)).toEqual(onLaptop);
  });

  it("answers null for anything else", () => {
    for (const raw of [
      null,
      "work",
      {},
      { id: 3, reason: "backups_folder" },
      { id: "work", reason: "other" },
      { id: "work", reason: "vault" },
      { ...WAITING_FOLDER, folder: undefined },
      { ...WAITING_FOLDER, why: "other" },
      { ...WAITING_FOLDER, why: "other_device" },
    ]) {
      expect(parseTakenVaultName(raw)).toBeNull();
    }
  });
});

describe("vaultNameHolder", () => {
  it("finds the vault whose folder the name would share", () => {
    const taken = vaults("My Notes", "São Paulo", "Straße");
    const holderOf = (name: string) => vaultNameHolder(name, taken)?.id ?? null;
    expect(holderOf("my  notes")).toBe("my-notes");
    expect(holderOf("My-Notes")).toBe("my-notes");
    expect(holderOf("SAO PAULO")).toBe("sao-paulo");
    expect(holderOf("STRASSE")).toBe("straße");
    expect(holderOf("My_Notes")).toBeNull();
    expect(holderOf("My Notes 2")).toBeNull();
    expect(holderOf("  ")).toBeNull();
  });

  it("leaves a name that a waiting folder of backups has to core", () => {
    expect(vaultNameHolder("Work", [WAITING_FOLDER])).toBeNull();
    expect(validateVaultName("Work", [WAITING_FOLDER])).toBeNull();
    const taken = [WAITING_FOLDER, ...vaults("Work")];
    expect(vaultNameHolder("Work", taken)?.reason).toBe("vault");
  });
});

describe("validateVaultName", () => {
  it("takes a name nobody has", () => {
    for (const name of ["Notes", "写真 2026", "C#", "📷 Fotos", "constructor"]) {
      expect(validateVaultName(name, vaults("Work"))).toBeNull();
    }
  });

  it("refuses the names of Upriv's own folders", () => {
    for (const name of ["Upriv backups", "upriv-backups", "UPRIV  Unlocked"]) {
      expect(validateVaultName(name, [])).toBe("reserved_by_upriv");
    }
  });

  it("refuses a name whose folder a system refuses", () => {
    expect(validateVaultName("Cón", [])).toBe("reserved");
    expect(validateVaultName("COM¹", [])).toBe("reserved");
    expect(validateVaultName("\u200b", [])).toBe("empty");
  });

  it("refuses control characters up to U+009F", () => {
    for (const char of ["\u0007", "\u007f", "\u0080", "\u009f"]) {
      expect(validateVaultName(`a${char}b`, [])).toBe("invalid_chars");
    }
  });

  it("says what the name itself breaks before what holds it", () => {
    expect(validateVaultName("Work.", vaults("Work"))).toBe("trailing");
    expect(validateVaultName("WORK", vaults("Work"))).toBe("taken");
  });
});

describe("vaultNameMessage", () => {
  it("says nothing of a free name", () => {
    expect(vaultNameMessage("Notes", vaults("Work"))).toBeNull();
  });

  it("says a vault has the name, or that the name makes its folder", () => {
    const taken = vaults("Férias 2026");
    expect(vaultNameMessage(" Férias  2026 ", taken)).toEqual({
      key: "vault.create.error.duplicate",
    });
    expect(vaultNameMessage("Ferias 2026", taken)).toEqual({
      key: "vault.name.same_folder",
      params: { vault: "Férias 2026", id: "ferias-2026" },
    });
  });

  it("names the folder of upriv-backups that holds the name", () => {
    expect(vaultNameMessage("Work", [BACKUPS_FOLDER])).toEqual({
      key: "vault.name.taken_by_backups_folder",
      params: { name: "work" },
    });
  });

  it("says why any other name is refused", () => {
    expect(vaultNameMessage("Upriv backups", [])).toEqual({ key: "vault.name.reserved_by_upriv" });
    expect(vaultNameMessage("a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH + 1), [])).toEqual({
      key: "vault.name.too_long",
      params: { max: VAULT_DISPLAY_NAME_MAX_LENGTH },
    });
  });
});

describe("vaultRenameMessage", () => {
  const work = { id: "work", display_name: "Work" };
  const taken = vaults("Work", "Notes");

  it("lets a vault keep its name, and write it another way", () => {
    expect(vaultRenameMessage(work, "Work", taken)).toBeNull();
    expect(vaultRenameMessage(work, "WORK", taken)).toBeNull();
  });

  it("refuses the name of another vault, and a name no vault may have", () => {
    expect(vaultRenameMessage(work, "notes", taken)?.key).toBe("vault.name.same_folder");
    expect(vaultRenameMessage(work, "a/b", taken)?.key).toBe("vault.name.invalid_chars");
  });
});

describe("vaultNameTakenMessage", () => {
  const registry = { [LAPTOP]: { system: "windows", number: 1, name: "Laptop" } } as const;
  const t = (key: string, params?: Record<string, string | number>) =>
    params ? `${key}(${Object.values(params).join(",")})` : key;
  const message = (error: RpcError, shownPath?: (path: string) => string) =>
    vaultNameTakenMessage(error, "Work", registry, t, shownPath);
  const taken = (details?: unknown) =>
    new RpcError(VAULT_ERROR_CODES.VAULT_NAME_TAKEN, "taken", details);

  it("says what core found holding the name", () => {
    expect(message(taken(BACKUPS_FOLDER))).toEqual({
      key: "vault.name.taken_by_backups_folder",
      params: { name: "work" },
    });
  });

  it("names the vault and the folder whose rename waits, and why", () => {
    const params = { vault: "Trip", folder: "/usb/upriv-backups/work" };
    expect(message(taken(WAITING_FOLDER))).toEqual({
      key: "vault.name.taken_by_waiting_backups.away",
      params,
    });
    expect(message(taken({ ...WAITING_FOLDER, why: "not_renamed" }), () => "USB/work")).toEqual({
      key: "vault.name.taken_by_waiting_backups.not_renamed",
      params: { vault: "Trip", folder: "USB/work" },
    });
    const device = { id: LAPTOP, system: "windows" };
    expect(message(taken({ ...WAITING_FOLDER, why: "other_device", device }))).toEqual({
      key: "vault.name.taken_by_waiting_backups.other_device",
      params: { ...params, device: "device.name(Laptop,7de42)" },
    });
  });

  it("leaves any other error, and one that does not say, to the app's own texts", () => {
    expect(message(new RpcError("io_error", "no"))).toBeNull();
    expect(message(taken())).toBeNull();
  });
});

describe("freeVaultName", () => {
  it("keeps a free name and numbers a taken one", () => {
    expect(freeVaultName("example", [])).toBe("example");
    expect(freeVaultName("example", vaults("Example"))).toBe("example 2");
    expect(freeVaultName("My-Notes", vaults("My Notes"))).toBe("My-Notes 2");
    expect(freeVaultName("example", vaults("example", "example 2"))).toBe("example 3");
    expect(freeVaultName("work", [WAITING_FOLDER])).toBe("work 2");
    expect(freeVaultName("Work", [BACKUPS_FOLDER])).toBe("Work 2");
  });

  it("writes _ for the characters no name holds, and vault where no name is left", () => {
    expect(freeVaultName("Notes:   2026", [])).toBe("Notes_ 2026");
    expect(freeVaultName("CON", [])).toBe("vault");
    expect(freeVaultName("Upriv backups", [])).toBe("vault");
    expect(freeVaultName("  ", vaults("Vault"))).toBe("vault 2");
  });

  it("cuts a long name to fit its number, and never through a character", () => {
    const stem = "a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH - 3);
    const long = `${stem}b📷`;
    expect(freeVaultName(long, [])).toBe(long);
    expect(freeVaultName(`${long}📷`, [])).toBe(long);
    expect(freeVaultName(`${stem}📷b`, vaults(`${stem}📷b`))).toBe(`${stem.slice(0, -1)}a 2`);
  });
});

describe("backupVaultName", () => {
  it("adds backup, then a number while that name is taken", () => {
    expect(backupVaultName("example", [])).toBe("example backup");
    expect(backupVaultName("example", vaults("example backup"))).toBe("example backup 2");
    expect(backupVaultName("example", vaults("example backup", "Example backup 2"))).toBe(
      "example backup 3",
    );
  });

  it("cuts a long name to fit both", () => {
    const long = "a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH);
    const name = backupVaultName(long, []);
    expect(name).toHaveLength(VAULT_DISPLAY_NAME_MAX_LENGTH);
    expect(name.endsWith("a backup")).toBe(true);
    expect(backupVaultName(long, vaults(name)).endsWith("a backup 2")).toBe(true);
  });
});
