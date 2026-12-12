import { describe, expect, it } from "vitest";
import en from "../../../shared/locales/en.json";
import es from "../../../shared/locales/es.json";
import ptBR from "../../../shared/locales/pt-BR.json";
import { QUIT_COPY, quitCopyForLocale } from "../quitCopy";

const LOCALES: Record<string, Record<string, string>> = { en, "pt-BR": ptBR, es };

describe("QUIT_COPY", () => {
  it("matches the quit warnings of every shared locale", () => {
    expect(Object.keys(QUIT_COPY).sort()).toEqual(Object.keys(LOCALES).sort());
    for (const [locale, strings] of Object.entries(LOCALES)) {
      expect(QUIT_COPY[locale]).toEqual({
        message: strings["warning.vault_unlocked_on_exit"],
        workMessage: strings["warning.work_running_on_exit"],
        workConfirm: strings["warning.work_running_on_exit_confirm"],
        workNow: strings["warning.work_running_on_exit_now"],
        confirm: strings["warning.vault_unlocked_on_exit_confirm"],
        now: strings["warning.vault_unlocked_on_exit_now"],
        cancel: strings["warning.vault_unlocked_on_exit_cancel"],
      });
    }
  });

  it("falls back to English for a locale it does not carry", () => {
    expect(quitCopyForLocale("fr")).toBe(QUIT_COPY.en);
  });
});
