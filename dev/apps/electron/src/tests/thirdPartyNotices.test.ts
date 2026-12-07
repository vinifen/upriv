import path from "node:path";
import { describe, expect, it } from "vitest";
import { thirdPartyNoticesPath } from "../thirdPartyNotices";

describe("thirdPartyNoticesPath", () => {
  it("reads a package's resources", () => {
    expect(
      thirdPartyNoticesPath(true, "/opt/Upriv/resources", "/opt/Upriv/resources/app.asar"),
    ).toBe(path.join("/opt/Upriv/resources", "THIRD-PARTY-NOTICES.txt"));
  });

  it("reads the dev tree's notices outside a package", () => {
    expect(
      thirdPartyNoticesPath(false, "/x/electron/dist/resources", "/src/upriv/dev/apps/electron"),
    ).toBe(path.join("/src/upriv/dev/target/notices/desktop/THIRD-PARTY-NOTICES.txt"));
  });
});
