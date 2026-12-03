/**
 * Same allowlist as `markdownLinkHref` in `@upriv/shared`.
 * Electron main cannot import that module (its compile root is this folder),
 * so the window-open gate repeats the check before `shell.openExternal`.
 */
const MAX_URL_LENGTH = 2048;

function hasForbiddenLinkChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

export function externalNavigationUrl(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (!url || url.length > MAX_URL_LENGTH) return null;
  if (hasForbiddenLinkChar(url) || /\s/.test(url)) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname) return null;
    return parsed.href;
  }
  if (parsed.protocol === "mailto:") {
    if (!parsed.pathname) return null;
    return parsed.href;
  }
  return null;
}

/**
 * Canonical page identity (scheme + authority + pathname, without query or hash)
 * used to lock renderer navigation (`will-navigate`, `will-redirect`) to the
 * app's own entry document.
 */
export function appPageKey(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  parsed.hash = "";
  parsed.search = "";
  return parsed.href;
}

export function isSameAppPage(candidateUrl: string, expectedPageKey: string | null): boolean {
  if (expectedPageKey === null) return false;
  const candidate = appPageKey(candidateUrl);
  return candidate !== null && candidate === expectedPageKey;
}
