import { expect, it } from "vitest";
import { folderShownName, joinFolder, phoneFolderAddress, phoneFolderInput } from "../paths";

it("round trips primary paths and preserves other tree identities", () => {
  const prefix = "content://com.android.externalstorage.documents/tree/";
  const primary = prefix + "primary%3ADocuments%2FA%20B";
  expect(phoneFolderAddress("/Documents/A B")).toBe(primary);
  expect(phoneFolderInput(primary)).toBe("Documents/A B");
  for (const address of [
    prefix + "home%3AWork",
    prefix + "1234-5678%3AWork",
    primary + "/document/primary%3ADocuments%2FA%20B%2FUpriv",
  ]) {
    expect(phoneFolderInput(address)).toBe(address);
    expect(phoneFolderAddress(address)).toBe(address);
  }
  for (const invalid of ["", "Documents//A", "../A"])
    expect(phoneFolderAddress(invalid)).toBe(invalid);
});

it("joins a folder inside a storage-access folder as that folder's own address", () => {
  const tree = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";
  const upriv = joinFolder("android", tree, "Upriv");
  expect(upriv).toBe(`${tree}/document/primary%3ADocuments%2FUpriv`);
  const unlocked = joinFolder("android", upriv, "upriv-unlocked");
  expect(unlocked).toBe(`${tree}/document/primary%3ADocuments%2FUpriv%2Fupriv-unlocked`);
  const card = "content://com.android.externalstorage.documents/tree/1234-5678%3A";
  expect(joinFolder("android", card, "Upriv")).toBe(`${card}/document/1234-5678%3AUpriv`);
  expect(folderShownName(joinFolder("android", unlocked, "50% off"))).toBe(
    "Documents/Upriv/upriv-unlocked/50% off",
  );
});
