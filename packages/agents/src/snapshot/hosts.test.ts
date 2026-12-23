import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { scriptSaid } from "./hosts";

describe("scriptSaid", () => {
  it("redacts before it takes the last lines, so no line of a private key is left", () => {
    const key = fakeSecret("private-key-pem", "cut");
    const said = scriptSaid(
      { exitCode: 1, stdout: "", stderr: `bad key:\n${key}\nstopped` },
      new Redactor().redact,
    );
    expect(said).toContain("[REDACTED:pem-private-key]");
    for (const line of key.split("\n").slice(1, -1)) expect(said).not.toContain(line);
  });
});
