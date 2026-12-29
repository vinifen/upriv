import { describe, expect, it } from "vitest";
import { folderShownName } from "@upriv/shared";
import {
  dataFolderAddress,
  isAndroidDocumentsDefaultGrant,
  isAndroidDocumentsUprivFolder,
  isAndroidSharedDocumentsRoot,
} from "../documentsGrant";

const USB = "content://com.android.externalstorage.documents/tree/ABCD-1234%3A";
const DOCUMENTS = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";
const DOCUMENTS_UPRIV =
  "content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FUpriv";

/** Documents as Android 9 gives it: a storage of its own. */
const HOME = "content://com.android.externalstorage.documents/tree/home%3A";
const HOME_UPRIV = "content://com.android.externalstorage.documents/tree/home%3AUpriv";

describe("Default's Documents grant", () => {
  it("is Documents itself, or the Upriv folder inside it", () => {
    expect(isAndroidSharedDocumentsRoot(DOCUMENTS)).toBe(true);
    expect(isAndroidDocumentsUprivFolder(DOCUMENTS_UPRIV)).toBe(true);
    expect(isAndroidDocumentsDefaultGrant(DOCUMENTS)).toBe(true);
    expect(isAndroidDocumentsDefaultGrant(DOCUMENTS_UPRIV)).toBe(true);
  });

  it("is Documents given as a storage of its own", () => {
    expect(isAndroidSharedDocumentsRoot(HOME)).toBe(true);
    expect(isAndroidDocumentsUprivFolder(HOME_UPRIV)).toBe(true);
    expect(isAndroidDocumentsDefaultGrant(HOME)).toBe(true);
    expect(isAndroidDocumentsDefaultGrant(HOME_UPRIV)).toBe(true);
    expect(isAndroidDocumentsDefaultGrant(`${HOME}Work`)).toBe(false);
    expect(dataFolderAddress(HOME)).toBe(`${HOME}/document/home%3AUpriv`);
    expect(folderShownName(dataFolderAddress(HOME))).toBe("Documents/Upriv");
  });

  it("is no other folder", () => {
    expect(isAndroidDocumentsDefaultGrant(USB)).toBe(false);
    expect(isAndroidSharedDocumentsRoot(DOCUMENTS_UPRIV)).toBe(false);
  });

  it("holds the data folder in Upriv, and any other grant is the data folder itself", () => {
    expect(dataFolderAddress(DOCUMENTS)).toBe(`${DOCUMENTS}/document/primary%3ADocuments%2FUpriv`);
    expect(folderShownName(dataFolderAddress(DOCUMENTS))).toBe("Documents/Upriv");
    expect(dataFolderAddress(DOCUMENTS_UPRIV)).toBe(DOCUMENTS_UPRIV);
    expect(dataFolderAddress(USB)).toBe(USB);
  });
});
