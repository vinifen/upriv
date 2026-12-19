import { beforeEach, describe, expect, it, vi } from "vitest";
import { QuitNowRequests, type QuitNowHost, type QuitNowRequest } from "../quitNowRequest";

function fakeHost(windowTakes = true) {
  const sent: QuitNowRequest[] = [];
  const timers: { fn: () => void; cancelled: boolean }[] = [];
  const host = {
    send: vi.fn((request: QuitNowRequest) => {
      sent.push(request);
      return windowTakes;
    }),
    withdraw: vi.fn(),
    confirmNatively: vi.fn(),
    quitNow: vi.fn(),
    focus: vi.fn(),
    schedule: vi.fn((fn: () => void) => {
      const timer = { fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    }),
  } satisfies QuitNowHost;
  const fire = () => {
    for (const timer of timers) if (!timer.cancelled) timer.fn();
  };
  return { host, sent, fire };
}

describe("QuitNowRequests", () => {
  let fake: ReturnType<typeof fakeHost>;
  let requests: QuitNowRequests;

  beforeEach(() => {
    fake = fakeHost();
    requests = new QuitNowRequests(fake.host);
  });

  it("rejects an answer without an id even when no request is pending", () => {
    expect(requests.answer(undefined, true)).toBe(false);
    requests.start(true);
    expect(requests.answer(undefined, true)).toBe(false);
    expect(requests.waiting).toBe(true);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
  });

  it("hands the request to the window with what the dialog knew of the vaults", () => {
    requests.start(null);
    expect(fake.sent).toEqual([{ id: 1, vaultsOpen: null }]);
    expect(requests.waiting).toBe(true);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
  });

  it("keeps one request across repeated close requests, and brings the window up", () => {
    requests.start(true);
    requests.start(false);
    expect(fake.sent).toHaveLength(1);
    expect(fake.host.focus).toHaveBeenCalledTimes(2);
  });

  it("quits once on the window's confirmation and ignores stale and repeated answers", () => {
    requests.start(true);
    expect(requests.answer(9, true)).toBe(false);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
    expect(requests.answer(1, true)).toBe(true);
    expect(requests.answer(1, true)).toBe(false);
    expect(fake.host.quitNow).toHaveBeenCalledTimes(1);
    expect(requests.waiting).toBe(false);
  });

  it("lets Cancel release the request without quitting, so the next close asks again", () => {
    requests.start(true);
    expect(requests.answer(1, false)).toBe(true);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
    requests.start(true);
    expect(fake.sent.map((request) => request.id)).toEqual([1, 2]);
  });

  it("asks natively, with Cancel, when the window never takes the request", () => {
    requests.start(true);
    fake.fire();
    expect(fake.host.withdraw).toHaveBeenCalledTimes(1);
    expect(fake.host.confirmNatively).toHaveBeenCalledTimes(1);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
    expect(requests.waiting).toBe(false);
    // A late answer to the withdrawn request changes nothing.
    expect(requests.answer(1, true)).toBe(false);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
  });

  it("waits for the person with no deadline once the window took the request", () => {
    requests.start(true);
    requests.took(1);
    fake.fire();
    expect(fake.host.confirmNatively).not.toHaveBeenCalled();
    expect(requests.waiting).toBe(true);
  });

  it("ignores a stale acknowledgement", () => {
    requests.start(true);
    requests.took(5);
    fake.fire();
    expect(fake.host.confirmNatively).toHaveBeenCalledTimes(1);
  });

  it("asks natively when the renderer hangs or its page loads again after taking the request", () => {
    requests.start(true);
    requests.took(1);
    requests.lost();
    expect(fake.host.withdraw).toHaveBeenCalledTimes(1);
    expect(fake.host.confirmNatively).toHaveBeenCalledTimes(1);
    expect(fake.host.quitNow).not.toHaveBeenCalled();
  });

  it("lets the person's Quit now stand when the window or its renderer is gone", () => {
    requests.start(true);
    requests.took(1);
    requests.gone();
    expect(fake.host.quitNow).toHaveBeenCalledTimes(1);
    expect(fake.host.confirmNatively).not.toHaveBeenCalled();
    requests.gone();
    expect(fake.host.quitNow).toHaveBeenCalledTimes(1);
  });

  it("does nothing on loss or a missing window while no request waits", () => {
    requests.lost();
    requests.gone();
    expect(fake.host.confirmNatively).not.toHaveBeenCalled();
    expect(fake.host.quitNow).not.toHaveBeenCalled();
  });

  it("quits at once when no window can take the request", () => {
    const missing = fakeHost(false);
    const alone = new QuitNowRequests(missing.host);
    alone.start(true);
    expect(missing.host.quitNow).toHaveBeenCalledTimes(1);
    expect(alone.waiting).toBe(false);
  });
});
