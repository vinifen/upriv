/**
 * Whether a vault is open when the quit dialog asked: `null` when the daemon
 * did not answer in time or answered something else, so the window speaks of
 * vaults that may be open.
 */
export type VaultsOpen = boolean | null;

/** What main sends the window once the person chose Quit now in the quit dialog. */
export interface QuitNowRequest {
  id: number;
  vaultsOpen: VaultsOpen;
}

/**
 * How long the window has to say it took a request before main asks in a
 * native window instead. A page that is not stuck answers at once.
 */
export const QUIT_NOW_ACK_TIMEOUT_MS = 3_000;

/** What the coordinator needs from main. */
export interface QuitNowHost {
  /** Hands the request to the window. False when no window can take it. */
  send(request: QuitNowRequest): boolean;
  /** Tells the window its request went away, so it closes its window. */
  withdraw(): void;
  /** Asks in a native window, with Cancel: the window cannot answer. */
  confirmNatively(): void;
  /** Starts the fast quit. */
  quitNow(): void;
  /** Brings the window up. */
  focus(): void;
  /** Runs `fn` once after `ms`; the call it returns cancels it. */
  schedule(fn: () => void, ms: number): () => void;
}

/**
 * The one Quit now request main waits on. The window owns the setting that
 * decides whether it asks; main only coordinates. A request the window took
 * waits for the person; one it never took (no page that listens, a page that
 * loaded again, a renderer that hangs) is asked in a native window with
 * Cancel, since silence never quits. With no window at all, the person's
 * Quit now in the quit dialog stands.
 */
export class QuitNowRequests {
  private sequence = 0;
  private pending: { id: number; cancelAckWait: (() => void) | null } | null = null;

  constructor(
    private readonly host: QuitNowHost,
    private readonly ackTimeoutMs: number = QUIT_NOW_ACK_TIMEOUT_MS,
  ) {}

  /** A request waits for the window's answer. */
  get waiting(): boolean {
    return this.pending !== null;
  }

  /**
   * The person chose Quit now in the quit dialog. A second ask while one
   * waits only brings the window up.
   */
  start(vaultsOpen: VaultsOpen): void {
    if (this.pending) {
      this.host.focus();
      return;
    }
    const id = ++this.sequence;
    if (!this.host.send({ id, vaultsOpen })) {
      this.host.quitNow();
      return;
    }
    const cancelAckWait = this.host.schedule(() => {
      if (this.pending?.id === id) this.lost();
    }, this.ackTimeoutMs);
    this.pending = { id, cancelAckWait };
    this.host.focus();
  }

  /** The window took request `id`: it now waits for the person, with no deadline. */
  took(id: unknown): void {
    const pending = this.pending;
    if (!pending || pending.id !== id) return;
    pending.cancelAckWait?.();
    pending.cancelAckWait = null;
  }

  /**
   * The window answered request `id`. Any other id is stale and changes
   * nothing. True when it was the request that waited.
   */
  answer(id: unknown, confirmed: boolean): boolean {
    if (!this.pending || this.pending.id !== id) return false;
    this.clear();
    if (confirmed) this.host.quitNow();
    return true;
  }

  /** The window will not answer: it hangs, its page loaded again, or it never took the request. */
  lost(): void {
    if (!this.pending) return;
    this.clear();
    this.host.withdraw();
    this.host.confirmNatively();
  }

  /** The window or its renderer is gone: the person's Quit now in the quit dialog stands. */
  gone(): void {
    if (!this.pending) return;
    this.clear();
    this.host.quitNow();
  }

  private clear(): void {
    this.pending?.cancelAckWait?.();
    this.pending = null;
  }
}
