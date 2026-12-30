import { describe, expect, it } from "vitest";
import { BRIDGE_ERROR_CODES, RpcError } from "../errors";
import { bridgeReplyValue, isElectronRenderer, parseInvokeFailure } from "../invoke";

describe("bridgeReplyValue", () => {
  it("answers the value of a reply that succeeded", () => {
    expect(bridgeReplyValue({ ok: true, value: { id: "notes" } })).toEqual({ id: "notes" });
  });

  it("throws a failure with the details core sent", () => {
    const details = { count: 1, items: [{ path: "Work/db", reason: "permission" }] };
    let thrown: unknown;
    try {
      bridgeReplyValue({ ok: false, error: "import_blocked: 1 items", details });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RpcError);
    expect((thrown as RpcError).code).toBe("import_blocked");
    expect((thrown as RpcError).details).toEqual(details);
  });

  it("throws a failure with no details as its wire code", () => {
    expect(() => bridgeReplyValue({ ok: false, error: "vault_open_elsewhere: not open" })).toThrow(
      expect.objectContaining({ code: "vault_open_elsewhere", details: undefined }),
    );
  });
});

describe("parseInvokeFailure", () => {
  it("passes through RpcError", () => {
    const err = new RpcError(BRIDGE_ERROR_CODES.RPC_TIMEOUT, "already");
    expect(parseInvokeFailure(err)).toBe(err);
  });

  it("parses daemon wire format from Error.message", () => {
    const err = parseInvokeFailure(
      new Error("Error invoking remote method 'x': Error: vault_open_elsewhere: not open"),
    );
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe("vault_open_elsewhere");
    expect(err.message).toBe("not open");
  });

  it("parses the main-process rpc_timeout message", () => {
    const err = parseInvokeFailure(
      new Error("Error invoking remote method 'x': Error: rpc_timeout: daemon RPC timeout: x"),
    );
    expect(err.code).toBe(BRIDGE_ERROR_CODES.RPC_TIMEOUT);
    expect(err.message).toBe("daemon RPC timeout: x");
  });

  it("keeps multiline daemon messages", () => {
    const err = parseInvokeFailure(
      new Error("Error invoking remote method 'x': Error: vault_settings_invalid: line 1\nline 2"),
    );
    expect(err.code).toBe("vault_settings_invalid");
    expect(err.message).toBe("line 1\nline 2");
  });

  it("wraps plain Error without wire format", () => {
    const err = parseInvokeFailure(new Error("preload boom"));
    expect(err.code).toBe(BRIDGE_ERROR_CODES.BRIDGE_INVOKE_FAILED);
    expect(err.message).toBe("preload boom");
  });

  it("maps daemon-process-down messages to daemon_unavailable", () => {
    const exited = parseInvokeFailure(new Error("upriv-daemon exited (code 1)"));
    expect(exited.code).toBe(BRIDGE_ERROR_CODES.DAEMON_UNAVAILABLE);
    const down = parseInvokeFailure(new Error("upriv-daemon is not running"));
    expect(down.code).toBe(BRIDGE_ERROR_CODES.DAEMON_UNAVAILABLE);
  });

  it("wraps non-Error values", () => {
    const err = parseInvokeFailure("string fail");
    expect(err.code).toBe(BRIDGE_ERROR_CODES.BRIDGE_INVOKE_FAILED);
    expect(err.message).toBe("string fail");
  });
});

describe("isElectronRenderer", () => {
  it("is false without window.upriv", () => {
    expect(isElectronRenderer()).toBe(false);
  });
});
