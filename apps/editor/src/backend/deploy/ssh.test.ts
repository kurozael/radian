import { describe, expect, it } from "vitest";
import { ownerOnlyAclArgs, restrictToOwner } from "./ssh.ts";

describe("deploy key file permissions", () => {
  it("asks icacls to drop inherited entries and grant only the current user", () => {
    expect(ownerOnlyAclArgs("C:\\Temp\\deploy-ssh-x\\id", { USERDOMAIN: "PC", USERNAME: "pilot" })).toEqual(["C:\\Temp\\deploy-ssh-x\\id", "/inheritance:r", "/grant:r", "PC\\pilot:F"]);
    expect(ownerOnlyAclArgs("id", { USERNAME: "pilot" })).toEqual(["id", "/inheritance:r", "/grant:r", "pilot:F"]);
  });

  it("does nothing outside Windows, where chmod 600 already suffices", async () => {
    await expect(restrictToOwner("/nonexistent/id", "linux")).resolves.toBeUndefined();
  });
});
