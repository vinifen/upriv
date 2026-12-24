/** Keep in sync with `@upriv/shared` `RpcErrorBody` (`core-rpc/errors.ts`). */
export type RpcErrorBody = { code: string; message: string; details?: unknown };

export const STARTUP_TIMEOUT_MS = 10_000;
/**
 * A call with no timeout of its own. Keep equal to `@upriv/shared`
 * `OPERATION_LIMIT_MS` (main is not bundled with the shared package).
 */
export const DEFAULT_RPC_TIMEOUT_MS = 600_000;
/**
 * The quit's Close now. A daemon still working when it runs out is stopped;
 * the next launch recovers its vaults. A normal quit has no limit: Close now
 * is its stop.
 */
export const SHUTDOWN_NOW_TIMEOUT_MS = 30_000;
/**
 * How long the quit waits to learn whether a vault is open, and in which
 * language to ask, before its dialog shows. Both answer at once from a daemon
 * that is not stuck.
 */
export const QUIT_PROBE_TIMEOUT_MS = 3_000;
export const SHUTDOWN_METHOD = "app_shutdown";

/** Keep in sync with `DAEMON_ERROR_MESSAGE_RE` in `apps/desktop/src/lib/invoke.ts`. */
export function formatRpcError(error: RpcErrorBody | undefined, fallback: string): string {
  if (!error) return fallback;
  return `${error.code}: ${error.message}`;
}

/** `timeoutMs <= 0` = no deadline: a job, a normal quit, or a native dialog. */
export function shouldArmRpcTimeout(timeoutMs: number): boolean {
  return timeoutMs > 0;
}

export function rpcTimeoutErrorMessage(method: string): string {
  return `rpc_timeout: daemon RPC timeout: ${method}`;
}

/**
 * Splits the daemon's output into lines and hands each one over whole. A line
 * has no size limit: the list of a folder with 100,000 files is one line of
 * several megabytes, and each chunk of it is looked at once.
 */
export function createLineReader(onLine: (line: string) => void): (chunk: string) => void {
  let parts: string[] = [];
  return (chunk) => {
    let from = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", from)) {
      parts.push(chunk.slice(from, end));
      const line = parts.join("");
      parts = [];
      from = end + 1;
      onLine(line);
    }
    if (from < chunk.length) parts.push(chunk.slice(from));
  };
}

export function parseDaemonStdoutLine(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

/** A daemon answer that failed: its `code: message` text, and the details core sent. */
export class DaemonRpcError extends Error {
  readonly details: unknown;

  constructor(body: RpcErrorBody | undefined, fallback: string) {
    super(formatRpcError(body, fallback));
    this.name = "DaemonRpcError";
    this.details = body?.details;
  }
}

/**
 * What `upriv-invoke` answers: the value, or the failure as its `code: message`
 * text with the details core sent. The preload hands it to the renderer as it
 * is, since an error thrown across the bridge keeps only its message.
 */
export type InvokeReply =
  { ok: true; value: unknown } | { ok: false; error: string; details?: unknown };

/** Run one invoke and settle it into a reply, so a failure never leaves the handler as a throw. */
export async function settleInvoke(run: () => Promise<unknown>): Promise<InvokeReply> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return error instanceof DaemonRpcError && error.details !== undefined
      ? { ok: false, error: text, details: error.details }
      : { ok: false, error: text };
  }
}
