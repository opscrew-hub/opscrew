import { readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import {
  mailcowApplySecrets,
  mailcowSecretsFile,
  readMailcowSecrets,
  removeMailcowSecrets,
} from "./mailcow-secrets";

const ALL = [{ id: "mailcow-install" }, { id: "mailcow-admin" }, { id: "mailcow-open" }];

describe("a mail server's secrets (103)", () => {
  it("makes them once, keeps them for the owner only and masks them", async () => {
    const deps = await createTestPhaseDeps();
    const fresh = { there: false, secured: false };
    const sent = await mailcowApplySecrets(deps, ALL, fresh);
    expect(Object.keys(sent).sort()).toEqual([
      "mailcowAdminPassword",
      "mailcowApiKey",
      "mailcowDbPassword",
      "mailcowDbRootPassword",
      "mailcowRedisPassword",
    ]);
    expect(new Set(Object.values(sent)).size).toBe(5);
    for (const value of Object.values(sent) as string[]) {
      expect(value).toMatch(/^[A-Za-z0-9]{32,40}$/);
      expect(deps.redactor.redact(`it is ${value}`)).not.toContain(value);
    }
    if (process.platform !== "win32") {
      expect((await stat(mailcowSecretsFile(deps.paths))).mode & 0o777).toBe(0o600);
    }
    // Kept before they are sent, so a rerun sends the same.
    expect(await mailcowApplySecrets(deps, ALL, fresh)).toEqual(sent);
  });

  it("sends the opening step none, and records no database secret of a mailcow already there", async () => {
    const deps = await createTestPhaseDeps();
    const there = { there: true, secured: false };
    expect(await mailcowApplySecrets(deps, [{ id: "mailcow-open" }], there)).toEqual({});
    const sent = await mailcowApplySecrets(deps, ALL, there);
    const kept = JSON.parse(await readFile(mailcowSecretsFile(deps.paths), "utf8"));
    expect(kept).toEqual({ adminPassword: sent.mailcowAdminPassword });
  });

  it("makes no admin password for a mailcow that already has another", async () => {
    const deps = await createTestPhaseDeps();
    const sent = await mailcowApplySecrets(deps, ALL, { there: true, secured: true });
    expect(sent).not.toHaveProperty("mailcowAdminPassword");
    expect(await readMailcowSecrets(deps)).toBeUndefined();
  });

  it("never replaces a damaged file, and removes it with the mail", async () => {
    const deps = await createTestPhaseDeps();
    await mailcowApplySecrets(deps, ALL, { there: false, secured: false });
    await writeFile(mailcowSecretsFile(deps.paths), "{}");
    await expect(readMailcowSecrets(deps)).rejects.toMatchObject({ code: "ARTIFACT_INVALID" });
    await removeMailcowSecrets(deps.paths);
    expect(await readMailcowSecrets(deps)).toBeUndefined();
  });
});
