import { describe, expect, it } from "vitest";
import { RpcError } from "@upriv/shared";
import en from "../../../../shared/locales/en.json";
import { mobileErrorI18nKey } from "../errorMessages";

describe("mobileErrorI18nKey", () => {
  it("says that a picked folder is not there, and to choose one", () => {
    const key = mobileErrorI18nKey(new RpcError("saf_unreachable", "the folder is not reachable"));
    expect(key).toBe("error.picked_folder_missing");
    expect(en[key as keyof typeof en]).toContain("The folder you chose is not there");
  });

  it("reads an error with no text of its own as the caller says", () => {
    expect(mobileErrorI18nKey(new Error("boom"), "error.unexpected")).toBe("error.unexpected");
  });
});
