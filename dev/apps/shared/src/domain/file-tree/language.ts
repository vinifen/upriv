import type { VaultFileLanguage } from "./types";

const IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".avif",
] as const;

/**
 * Video the file manager plays, by range from RAM. Whether a file plays is up
 * to its codecs: one the player cannot decode shows a notice instead.
 */
export const VIDEO_EXTENSIONS = [".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".3gp"] as const;

/** Audio the file manager plays, by range from RAM, as {@link VIDEO_EXTENSIONS}. */
export const AUDIO_EXTENSIONS = [
  ".mp3",
  ".m4a",
  ".m4b",
  ".aac",
  ".flac",
  ".wav",
  ".ogg",
  ".oga",
  ".opus",
  ".weba",
] as const;

/**
 * Opaque in the in-app editor (still stored). Classification only — import does
 * not skip these types. The video and audio here hold codecs neither player
 * decodes.
 */
const BINARY_EXTENSIONS = [
  ".ogv",
  ".wmv",
  ".flv",
  ".mpeg",
  ".mpg",
  ".wma",
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".tgz",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dmg",
  ".iso",
  ".bin",
  ".dat",
  ".apk",
  ".ipa",
  ".jar",
] as const;

function endsWithAny(lower: string, extensions: readonly string[]): boolean {
  return extensions.some((ext) => lower.endsWith(ext));
}

export function vaultFileLanguageFromPath(path: string, mimeHint?: string): VaultFileLanguage {
  const lower = path.toLowerCase();
  if (endsWithAny(lower, VIDEO_EXTENSIONS)) return "video";
  if (endsWithAny(lower, AUDIO_EXTENSIONS)) return "audio";
  if (endsWithAny(lower, BINARY_EXTENSIONS)) return "binary";
  const mime = mimeHint?.trim().toLowerCase() ?? "";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (endsWithAny(lower, IMAGE_EXTENSIONS)) return "image";
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".sh")) return "shell";
  if (lower.endsWith(".env") || lower.includes(".env.")) return "env";
  return "text";
}

/** Audio or video: played by range, never read whole. */
export function isMediaLanguage(language: VaultFileLanguage): language is "video" | "audio" {
  return language === "video" || language === "audio";
}

/** A file the editor shows and edits as text: a note, plain text, a shell script, an env file. */
export function isTextLanguage(language: VaultFileLanguage): boolean {
  return (
    language === "markdown" || language === "text" || language === "shell" || language === "env"
  );
}

/** MIME for an image path (used when materializing a data URL). */
export function imageMimeFromPath(path: string, mimeHint?: string): string {
  const hint = mimeHint?.trim().toLowerCase();
  if (hint?.startsWith("image/")) return hint;
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".avif")) return "image/avif";
  return "image/jpeg";
}

export function imageDataUrlFromBase64(base64: string, path: string, mimeHint?: string): string {
  return `data:${imageMimeFromPath(path, mimeHint)};base64,${base64}`;
}
