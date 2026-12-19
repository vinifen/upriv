import { expect, it } from "vitest";
import { phoneFolderAddress, phoneFolderInput } from "../paths";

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
