import { describe, expect, it } from "vitest";
import { withSocketTmpdir } from "../instanceLock";

/** The TMPDIR the lock is taken under, and the one left after it. */
function under(tmpdir: string | undefined) {
  const env: NodeJS.ProcessEnv = tmpdir === undefined ? {} : { TMPDIR: tmpdir };
  return { lock: withSocketTmpdir(env, () => env.TMPDIR), after: env.TMPDIR };
}

describe("withSocketTmpdir", () => {
  it.each([undefined, "/var/tmp", "/tmp/upriv-run.Ab12Cd"])("keeps a TMPDIR of %s", (tmpdir) => {
    expect(under(tmpdir)).toEqual({ lock: tmpdir, after: tmpdir });
  });

  it("takes the lock under /tmp when a socket does not fit in TMPDIR", () => {
    const long = `/home/me/${"folder/".repeat(12)}tmp`;
    expect(under(long)).toEqual({ lock: "/tmp", after: long });
  });

  it("counts bytes, as a socket's path does", () => {
    const accents = `/home/${"ç".repeat(30)}`;
    expect(under(accents).lock).toBe("/tmp");
  });

  it("gives TMPDIR back when the lock throws", () => {
    const long = `/home/me/${"folder/".repeat(12)}tmp`;
    const env: NodeJS.ProcessEnv = { TMPDIR: long };
    expect(() =>
      withSocketTmpdir(env, () => {
        throw new Error("no lock");
      }),
    ).toThrow("no lock");
    expect(env.TMPDIR).toBe(long);
  });
});
