import { PlantedRepositoryError, Redactor } from "@opscrew/core";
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

describe("Git's refusal of a folder that looks like a repository of its own", () => {
  it("is one clear error, also where a call allows a failure, and isRepo passes it on", async () => {
    const stderr =
      "fatal: cannot use bare repository '/repo/apps/web' (safe.bareRepository is 'explicit')\n";
    const client = new GitClient({
      cwd: "/repo/apps/web",
      env: {},
      runner: { run: async () => ({ exitCode: 128, stdout: "", stderr }) },
    });
    for (const call of [
      () => client.isRepo(),
      () => client.branchExists("main"),
      () => client.add(["a"]),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PlantedRepositoryError);
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect((error as Error).message).toContain(
        "/repo/apps/web holds files that look like a Git repository",
      );
      expect(`${(error as Error).message} ${(error as PlantedRepositoryError).hint}`).not.toContain(
        "git init",
      );
    }
  });
});
