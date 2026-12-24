import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { runKeyScript } from "./keys-servers";

describe("runKeyScript", () => {
  it.each([
    ["whole", 0],
    ["without its first line", 1],
  ])(
    "redacts before it takes the last lines, so no line of a private key is left: %s",
    async (_name, from) => {
      const key = fakeSecret("private-key-pem", "cut").split("\n").slice(from).join("\n");
      const holder = {
        deps: await createTestPhaseDeps(),
        plan: testPlan(),
        server: "app",
        via: "ssh" as const,
        words: "the app's server",
      };
      const shell = {
        host: "server",
        run: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: `bad key:\n${key.split("\n").slice(0, -1).join("\n")}\nstopped`,
        }),
      };
      const error = (await runKeyScript(holder, shell, "true", "add the key").catch(
        (e: unknown) => e,
      )) as Error;
      expect(error.message).toContain("[REDACTED:p");
      for (const line of key.split("\n").slice(1, -1)) expect(error.message).not.toContain(line);
    },
  );
});
