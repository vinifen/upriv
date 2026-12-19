import { describe, expect, it } from "vitest";
import en from "../../../../../locales/en.json";
import type { I18nKey } from "../../../../i18n/catalog";
import { interpolate } from "../../../../i18n/interpolate";
import type { I18nParams } from "../../../../i18n/types";
import { RpcError } from "../../../core-rpc/errors";
import {
  insufficientRam,
  insufficientRamMessage,
  insufficientRamText,
  sizedErrorMessage,
} from "../insufficientRam";

const t = (key: I18nKey, params?: I18nParams) =>
  interpolate((en as Record<string, string>)[key] ?? key, params);

const MIB = 1024 * 1024;
const short = new RpcError("insufficient_ram", "short", {
  needed: 320 * MIB,
  available: 200 * MIB,
});
const unread = new RpcError("insufficient_ram", "short", { needed: 320 * MIB, available: null });
const importShort = new RpcError("insufficient_ram_import", "short", {
  needed: 96 * MIB,
  available: 40 * MIB,
});
const importUnread = new RpcError("insufficient_ram_import", "short", {
  needed: 96 * MIB,
  available: null,
});

describe("insufficientRam", () => {
  it("reads the sizes of an insufficient_ram refusal", () => {
    expect(insufficientRam(short)).toEqual({ needed: 320 * MIB, available: 200 * MIB });
    expect(insufficientRam(unread)).toEqual({ needed: 320 * MIB, available: null });
  });

  it("reads the sizes of a .7z import's refusal", () => {
    expect(insufficientRam(importShort)).toEqual({ needed: 96 * MIB, available: 40 * MIB });
    expect(insufficientRam(importUnread)).toEqual({ needed: 96 * MIB, available: null });
  });

  it("reads nothing from another error or one without sizes", () => {
    expect(insufficientRam(new RpcError("insufficient_ram", "short"))).toBeNull();
    expect(insufficientRam(new RpcError("insufficient_ram_export", "short", { needed: 1 }))).toBe(
      null,
    );
    expect(insufficientRam(new RpcError("wrong_password", "no"))).toBeNull();
    expect(insufficientRam(new Error("other"))).toBeNull();
  });
});

describe("the message with sizes", () => {
  it("names the memory needed and what is free", () => {
    expect(insufficientRamText(short, t)).toBe(
      "Unlocking this vault takes 320.0 MiB of free memory, and 200.0 MiB is free now. Close other programs and try again.",
    );
    expect(insufficientRamText(unread, t)).toBe(
      "Unlocking this vault takes 320.0 MiB of free memory, and this device could not give it. Close other programs and try again.",
    );
  });

  it("offers less memory where the person chooses it", () => {
    expect(insufficientRamMessage(short, { lower: true })?.key).toBe(
      "error.insufficient_ram_free_lower",
    );
    expect(insufficientRamMessage(unread, { lower: true })?.key).toBe(
      "error.insufficient_ram_unread_lower",
    );
    expect(insufficientRamText(short, t, { lower: true })).toContain("or choose less memory");
  });

  it("says a .7z import needs the memory, which the person does not choose", () => {
    expect(insufficientRamText(importShort, t, { lower: true })).toBe(
      "Importing this .7z takes 96.0 MiB of free memory, and 40.0 MiB is free now. Close other programs and try again.",
    );
    expect(insufficientRamMessage(importUnread)).toEqual({
      key: "error.insufficient_ram_import_unread",
      params: { needed: "96.0 MiB" },
    });
  });

  it("leaves any other error to its own message", () => {
    expect(insufficientRamText(new RpcError("wrong_password", "no"), t)).toBeNull();
    expect(insufficientRamMessage(new RpcError("insufficient_ram", "short"))).toBeNull();
  });
});

describe("sizedErrorMessage", () => {
  it("gives a refusal for lack of RAM its sizes, and any other error its key", () => {
    expect(sizedErrorMessage(short, "error.insufficient_ram")).toEqual({
      key: "error.insufficient_ram_free",
      params: { needed: "320.0 MiB", available: "200.0 MiB" },
    });
    expect(sizedErrorMessage(unread, "error.insufficient_ram", { lower: true }).key).toBe(
      "error.insufficient_ram_unread_lower",
    );
    expect(sizedErrorMessage(new RpcError("wrong_password", "no"), "error.wrong_password")).toEqual(
      { key: "error.wrong_password" },
    );
  });
});
