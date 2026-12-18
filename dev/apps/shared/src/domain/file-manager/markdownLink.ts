/** Reject enormous hrefs before they reach the OS handler. */
const MAX_MARKDOWN_LINK_LENGTH = 2048;

function hasForbiddenLinkChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

/**
 * Absolute `http`, `https`, and `mailto` links a markdown note may open.
 * Anything else (including `javascript:`, `data:`, `file:`, userinfo, and
 * relative URLs) is not a navigation target. The returned string is the
 * normalized `URL.href`.
 *
 * Electron main repeats this check in `externalNavigationUrl` (it cannot
 * import this module). Keep the two functions in lockstep.
 */
export function markdownLinkHref(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (!url || url.length > MAX_MARKDOWN_LINK_LENGTH) return null;
  if (hasForbiddenLinkChar(url) || /\s/.test(url)) return null;

  let parsed: {
    protocol: string;
    username: string;
    password: string;
    hostname: string;
    pathname: string;
    href: string;
  };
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

const SHORTENERS = new Set([
  "bit.ly",
  "tinyurl.com",
  "t.co",
  "is.gd",
  "goo.gl",
  "ow.ly",
  "buff.ly",
  "rb.gy",
  "shorturl.at",
  "cutt.ly",
]);

interface LinkWarning {
  reason: "mismatch" | "invalid_label" | "email" | "http" | "ip" | "international" | "shortener";
  params?: Record<string, string>;
}

/** A leading address can have a caption. Keep explicit URLs and www hosts
 * unambiguous even when the last component looks like a file extension. */
function addressInLabel(label: string): string | null {
  const first = label.trim().split(/\s+/, 1)[0];
  if (!first) return null;
  if (/^https?:\/\//i.test(first)) return first;
  if (!/^(?:[\w-]+\.)+[a-z]{2,}(?:[/:?#]|$)/i.test(first)) return null;
  if (
    !/^www\./i.test(first) &&
    /^[\w.-]+\.(?:md|markdown|pdf|txt|docx?|xlsx?|pptx?|csv|json|png|jpe?g|gif|webp|svg|mp3|mp4)$/i.test(
      first,
    )
  ) {
    return null;
  }
  return "https://" + first;
}

/** Collect every applicable warning for an address accepted by markdownLinkHref. */
export function linkWarnings(url: string, label: string): LinkWarning[] {
  const warnings: LinkWarning[] = [];
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const shown = addressInLabel(label);
  if (shown) {
    const claimed = markdownLinkHref(shown);
    if (!claimed) warnings.push({ reason: "invalid_label" });
    else if (parsed.protocol === "mailto:") warnings.push({ reason: "email" });
    else {
      const displayed = new URL(claimed).hostname.replace(/\.$/, "");
      if (displayed !== host) warnings.push({ reason: "mismatch", params: { displayed, host } });
    }
  }
  if (parsed.protocol === "http:") warnings.push({ reason: "http" });
  if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) warnings.push({ reason: "ip" });
  if (host.split(".").some((part) => part.startsWith("xn--")))
    warnings.push({ reason: "international" });
  if (SHORTENERS.has(host.replace(/^www\./, ""))) warnings.push({ reason: "shortener" });
  return warnings;
}
