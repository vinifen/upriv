/**
 * The longest TMPDIR a socket fits under. A socket's whole path holds about
 * 100 bytes, and Chromium adds a folder and a name of its own.
 */
const LONGEST_SOCKET_TMPDIR = 56;

/**
 * Runs `takeLock`, for which Chromium puts a socket in TMPDIR (Linux and
 * macOS). Under a longer TMPDIR that path is too long, and Chromium ends the
 * process: for this call alone the socket goes in `/tmp`.
 */
export function withSocketTmpdir<T>(env: NodeJS.ProcessEnv, takeLock: () => T): T {
  const tmpdir = env.TMPDIR;
  if (tmpdir === undefined || Buffer.byteLength(tmpdir) <= LONGEST_SOCKET_TMPDIR) {
    return takeLock();
  }
  env.TMPDIR = "/tmp";
  try {
    return takeLock();
  } finally {
    env.TMPDIR = tmpdir;
  }
}
