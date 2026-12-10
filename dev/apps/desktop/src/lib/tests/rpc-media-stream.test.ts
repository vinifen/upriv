import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => ({ desktopInvokeRaw: vi.fn() }));
vi.mock("@/lib/invoke", () => invoke);

import { rpcMediaStreamClose, rpcMediaStreamOpen } from "@/lib/rpc";

beforeEach(() => invoke.desktopInvokeRaw.mockReset());

describe("rpcMediaStreamOpen", () => {
  it("asks main for a stream of one file of the vault", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue({ token: "t0k", url: "upriv-media://stream/t0k" });
    await expect(rpcMediaStreamOpen("notes", "/trip.mp4")).resolves.toEqual({
      token: "t0k",
      url: "upriv-media://stream/t0k",
    });
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("media_stream_open", {
      id: "notes",
      path: "/trip.mp4",
    });
  });

  it("plays from no address but a stream's", async () => {
    for (const answer of [
      null,
      { token: "t0k" },
      { token: "", url: "upriv-media://stream/x" },
      { token: "t0k", url: "https://example.com/trip.mp4" },
      { token: "t0k", url: "file:///home/a/trip.mp4" },
    ]) {
      invoke.desktopInvokeRaw.mockResolvedValue(answer);
      await expect(rpcMediaStreamOpen("notes", "/trip.mp4")).rejects.toMatchObject({
        code: "invalid_response",
      });
    }
  });
});

describe("rpcMediaStreamClose", () => {
  it("ends the stream by its token", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue(null);
    await rpcMediaStreamClose("t0k");
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("media_stream_close", { token: "t0k" });
  });
});
