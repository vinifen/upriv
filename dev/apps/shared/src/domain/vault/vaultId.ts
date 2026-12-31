import { hasRefusedCharacter } from "../format/nameCharacters";
import { isWindowsReservedName } from "../format/windowsReserved";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "./constants";

/*
 * A vault's id: the folder form of its name, as core makes it
 * (`paths/vault_id.rs`, where each rule says why). Core decides the id; the
 * screen works it out to answer while the person types. Both run
 * `vault-id-cases.json`.
 */

/**
 * The emoji from U+2190 up, and the whole of U+1F000 to U+1FFFF. A table of
 * Upriv's own: the engine's list changes with its Unicode version.
 */
const EMOJI =
  /[\u2194-\u2199\u21a9-\u21aa\u231a-\u231b\u2328\u23cf\u23e9-\u23f3\u23f8-\u23fa\u24c2\u25aa-\u25ab\u25b6\u25c0\u25fb-\u25fe\u2600-\u2604\u260e\u2611\u2614-\u2615\u2618\u261d\u2620\u2622-\u2623\u2626\u262a\u262e-\u262f\u2638-\u263a\u2640\u2642\u2648-\u2653\u265f-\u2660\u2663\u2665-\u2666\u2668\u267b\u267e-\u267f\u2692-\u2697\u2699\u269b-\u269c\u26a0-\u26a1\u26a7\u26aa-\u26ab\u26b0-\u26b1\u26bd-\u26be\u26c4-\u26c5\u26c8\u26ce-\u26cf\u26d1\u26d3-\u26d4\u26e9-\u26ea\u26f0-\u26f5\u26f7-\u26fa\u26fd\u2702\u2705\u2708-\u270d\u270f\u2712\u2714\u2716\u271d\u2721\u2728\u2733-\u2734\u2744\u2747\u274c\u274e\u2753-\u2755\u2757\u2763-\u2764\u2795-\u2797\u27a1\u27b0\u27bf\u2934-\u2935\u2b05-\u2b07\u2b1b-\u2b1c\u2b50\u2b55\u3030\u303d\u3297\u3299\u{1f000}-\u{1ffff}]/u;

/** Characters that take no room on the screen, the marks among them first. */
const INVISIBLE =
  /[\u034f\u17b4-\u17b5\u180b-\u180f\ufe00-\ufe0f\u00ad\u061c\u115f-\u1160\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;

const SKIN_TONE = /[\u{1f3fb}-\u{1f3ff}]/u;
/** Two of them, side by side, are one flag. */
const FLAG_LETTER = /[\u{1f1e6}-\u{1f1ff}]/u;
const COMBINING_MARK = /\p{M}/u;
const WHITE_SPACE = /\p{White_Space}/u;
/** Joins the emoji beside it into one. */
const JOINER = "\u200d";
/** The box around a number: U+0031 U+FE0F U+20E3 is one key. */
const KEYCAP = "\u20e3";

/** The folders of Upriv's own that a vault's folder would be taken for. */
const UPRIV_FOLDER_NAMES: readonly string[] = ["upriv-backups", "upriv-unlocked"];

/** The composed characters of a name, with a place in them. */
class NameReader {
  private readonly chars: readonly string[];
  private at = 0;

  constructor(name: string) {
    this.chars = [...name.normalize("NFC")];
  }

  get done(): boolean {
    return this.at >= this.chars.length;
  }

  peek(): string {
    return this.chars[this.at] ?? "";
  }

  take(): string {
    const char = this.peek();
    this.at += 1;
    return char;
  }

  /**
   * What the person sees at this place: `_` for one emoji, however many
   * characters it is made of, nothing for a character nobody sees, or the
   * character itself.
   */
  takeSeen(): string {
    const char = this.take();
    if (INVISIBLE.test(char) || char === KEYCAP) return "";
    if (!EMOJI.test(char)) return char;
    if (FLAG_LETTER.test(char) && FLAG_LETTER.test(this.peek())) this.take();
    while (
      INVISIBLE.test(this.peek()) ||
      SKIN_TONE.test(this.peek()) ||
      COMBINING_MARK.test(this.peek())
    ) {
      if (this.take() === JOINER && EMOJI.test(this.peek())) this.take();
    }
    return "_";
  }
}

/** The lowercase letter from A to Z under `char`, whatever its accents; empty when it is none. */
function plainLetter(char: string): string {
  return /^[a-z]/i.exec(char.normalize("NFD"))?.[0].toLowerCase() ?? "";
}

/** `char` in lowercase, or as it is when its lowercase is more than one character. */
function lowercase(char: string): string {
  const lower = char.toLowerCase();
  return [...lower].length === 1 ? lower : char;
}

/**
 * The id of a vault named `name`: as many characters as the person sees in
 * it. Empty when nothing of it is seen.
 */
export function vaultIdOf(name: string): string {
  const reader = new NameReader(name);
  let id = "";
  while (!reader.done) {
    const letter = plainLetter(reader.peek());
    if (letter) {
      reader.take();
      // Accents that compose with no letter, and what hides among them.
      while (COMBINING_MARK.test(reader.peek()) || INVISIBLE.test(reader.peek())) reader.take();
      id += letter;
      continue;
    }
    const seen = reader.takeSeen();
    // Linux and macOS hide a folder that starts with a dot.
    const dash = WHITE_SPACE.test(seen) || (seen === "." && id === "");
    id += dash ? "-" : lowercase(seen);
  }
  return id.normalize("NFC");
}

/**
 * `name` as the name of a file Upriv makes (core `text_for_file_name`): each
 * emoji is `_`, and characters nobody sees go. The rest stays as typed.
 */
export function textForFileName(name: string): string {
  const reader = new NameReader(name);
  let text = "";
  while (!reader.done) text += reader.takeSeen();
  return text.normalize("NFC");
}

/** Whether `id` is the name of one of Upriv's own folders. */
export function isUprivFolderName(id: string): boolean {
  return UPRIV_FOLDER_NAMES.includes(id);
}

/** Whether `id` is the id of a name a vault may have, as core `vault_id_is_valid`. */
export function vaultIdIsValid(id: string): boolean {
  return (
    id !== "" &&
    id.length <= VAULT_DISPLAY_NAME_MAX_LENGTH &&
    !id.endsWith(".") &&
    !hasRefusedCharacter(id) &&
    !isUprivFolderName(id) &&
    !isWindowsReservedName(id) &&
    vaultIdOf(id) === id
  );
}

/** What two ids that some system takes for one folder share. */
function vaultIdKey(id: string): string {
  return id.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
}

/**
 * Whether some system takes the two ids for one folder: Windows, a Mac, and a
 * phone's storage each join their own letters (`straße` and `strasse`), and a
 * data folder moves between them all.
 */
export function sameVaultId(a: string, b: string): boolean {
  return vaultIdKey(a) === vaultIdKey(b);
}

/** Whether `typed` is the id asked for to confirm a delete, however the keyboard writes its letters. */
export function confirmsVaultId(typed: string, id: string): boolean {
  return sameVaultId(typed.trim(), id);
}
