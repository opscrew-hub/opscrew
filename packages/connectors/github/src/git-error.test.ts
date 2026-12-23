import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { GitClient } from "./git";

describe("a failed git command's last lines", () => {
  it("are taken after redaction, so no line of a private key is left", async () => {
    const key = fakeSecret("private-key-pem", "cut");
    const client = new GitClient({
      cwd: "/repo",
      env: {},
      redactor: new Redactor(),
      runner: {
        run: async () => ({ exitCode: 1, stdout: "", stderr: `bad key:\n${key}\nstopped` }),
      },
    });
    const error = (await client.commit("a commit").catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("[REDACTED:pem-private-key]");
    for (const line of key.split("\n").slice(1, -1)) expect(error.message).not.toContain(line);
  });
});
