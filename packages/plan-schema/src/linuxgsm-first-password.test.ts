import { describe, expect, it } from "vitest";
import { LINUXGSM_FIRST_PASSWORDS, linuxGsmFirstPassword } from "./linuxgsm-first-password";

describe("the first password of a LinuxGSM game", () => {
  it("is one of seven games'", () => {
    expect([...LINUXGSM_FIRST_PASSWORDS.keys()]).toEqual([
      "fctrserver",
      "inssserver",
      "ns2cserver",
      "ns2server",
      "pzserver",
      "rustserver",
      "wurmserver",
    ]);
    expect(linuxGsmFirstPassword("vhserver")).toBeUndefined();
    expect(linuxGsmFirstPassword("constructor")).toBeUndefined();
    expect(linuxGsmFirstPassword(undefined)).toBeUndefined();
  });
});
