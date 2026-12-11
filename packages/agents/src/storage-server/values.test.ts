import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildAppEnvironment } from "../provision/secrets";
import { assembleAppEnv } from "../shared/app-env";
import { generatedValuesFile, registerAppSecrets } from "../shared/app-secrets";
import { createTestPhaseDeps, HOST_KEY } from "../testing";
import { FILES_KNOWN_HOSTS as KNOWN_HOSTS, linksPlan } from "./__fixtures__/plans";
import {
  ensureStorageValues,
  linksServer,
  type StorageValues,
  storageServerValues,
} from "./values";

/** 32 bytes for the signing secret, then anything (the SFTP key's check bytes). */
function randomOf(hex: string): (size: number) => Buffer {
  return (size) => (size === 32 ? Buffer.from(hex, "hex") : Buffer.alloc(size, 7));
}

describe("the storage server's generated values", () => {
  it("makes key 1, its secret from 32 random bytes and an OpenSSH key pair once, then keeps them", async () => {
    const deps = await createTestPhaseDeps();
    const secret = fakeToken("{{hex:64}}", "storage-secret");
    const values = await ensureStorageValues(deps, randomOf(secret));
    expect(values).toEqual({
      key: 1,
      secret,
      sftpPrivateKey: expect.stringMatching(
        /^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END OPENSSH PRIVATE KEY-----\n$/,
      ),
      sftpPublicKey: expect.stringMatching(
        new RegExp(
          `^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+ opscrew-sftp@${deps.paths.projectId}$`,
        ),
      ),
    });
    expect(values.secret).toMatch(/^[0-9a-f]{64}$/);
    const kept = JSON.parse(await readFile(generatedValuesFile(deps), "utf8"));
    expect(kept.storage).toEqual(values);
    // A later run keeps them, and takes no randomness.
    const again = await ensureStorageValues(deps, () => {
      throw new Error("no new values");
    });
    expect(again).toEqual(values);
    // Both secrets are masked.
    const text = deps.redactor.redact(`${values.secret} ${values.sftpPrivateKey}`);
    expect(text).not.toContain(values.secret);
    expect(text).not.toContain(values.sftpPrivateKey);
  });

  it("keeps a valid storage entry unchanged when an unrelated generated value is damaged", async () => {
    const deps = await createTestPhaseDeps();
    const secret = fakeToken("{{hex:64}}", "storage-secret-kept");
    const first = await ensureStorageValues(deps, randomOf(secret));
    const damaged = `${JSON.stringify({ dbPassword: "", storage: first })}\n`;
    await writeFile(generatedValuesFile(deps), damaged);
    const again = await ensureStorageValues(deps, () => {
      throw new Error("must not generate new storage values");
    });
    expect(again).toEqual(first);
    expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(damaged);
  });

  it("never writes over a damaged storage entry", async () => {
    const deps = await createTestPhaseDeps();
    const damaged = `${JSON.stringify({ storage: { key: 1, secret: "short" } })}\n`;
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(generatedValuesFile(deps), damaged);
    await expect(
      ensureStorageValues(deps, randomOf(fakeToken("{{hex:64}}"))),
    ).rejects.toMatchObject({ code: "ARTIFACT_INVALID" });
    expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(damaged);
  });
});

describe("the app's STORAGE_* values", () => {
  const values = (key = 1): StorageValues => ({
    key,
    secret: fakeToken("{{hex:64}}", "storage-secret"),
    sftpPrivateKey:
      "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n",
    sftpPublicKey: "ssh-ed25519 AAAA opscrew-sftp@test",
  });

  it("are the eight of the plan's table, with the private address and the pinned host key", () => {
    const plan = linksPlan();
    const address = plan.network?.members.find((member) => member.name === "files")?.address;
    expect(address).toMatch(/^10\./);
    expect(storageServerValues(plan, values(), { port: 2222, knownHosts: KNOWN_HOSTS })).toEqual({
      STORAGE_URL: "https://storage.shop.example.com",
      STORAGE_SIGNING_KEY_ID: "k1",
      STORAGE_SIGNING_SECRET: values().secret,
      STORAGE_SFTP_HOST: address,
      STORAGE_SFTP_PORT: "2222",
      STORAGE_SFTP_USER: "opscrew-sftp",
      STORAGE_SFTP_PRIVATE_KEY: values().sftpPrivateKey,
      STORAGE_SFTP_HOST_KEY: HOST_KEY,
    });
    expect(linksServer(plan)?.name).toBe("files");
  });

  it("number the signing key k1, k2, …", () => {
    const sftp = { port: 22, knownHosts: KNOWN_HOSTS };
    expect(storageServerValues(linksPlan(), values(2), sftp).STORAGE_SIGNING_KEY_ID).toBe("k2");
  });

  it("take the pinned Ed25519 key of several, as <type> <base64>", () => {
    const knownHosts = [
      "# pinned by OpsCrew",
      "[203.0.113.20]:2222 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=",
      `[203.0.113.20]:2222 ${HOST_KEY}`,
      "",
    ].join("\n");
    const result = storageServerValues(linksPlan(), values(), { port: 22, knownHosts });
    expect(result.STORAGE_SFTP_HOST_KEY).toBe(HOST_KEY);
  });

  it("go into the app's values, and a STORAGE_* name the plan lists is never asked for", async () => {
    const plan = linksPlan([
      { name: "STORAGE_URL", secret: false, source: "user" },
      { name: "STORAGE_SIGNING_SECRET", secret: true, source: "user" },
    ]);
    const storageServer = storageServerValues(plan, values(), {
      port: 22,
      knownHosts: KNOWN_HOSTS,
    });
    const asked: string[] = [];
    const environment = await assembleAppEnv({
      plan,
      storageServer,
      ask: async ({ name }) => {
        asked.push(name);
        return { value: "typed" };
      },
    });
    expect(asked).toEqual([]);
    expect(Object.keys(storageServer)).toHaveLength(8);
    for (const [name, value] of Object.entries(storageServer)) {
      expect(environment.values.app[name]).toBe(value);
      expect(environment.names).toContain(name);
    }
    expect(environment.appEnv).toContain("STORAGE_SFTP_USER=opscrew-sftp\n");
    expect(environment.appEnv).toContain(
      'STORAGE_SFTP_PRIVATE_KEY="-----BEGIN OPENSSH PRIVATE KEY-----\\nAAAA\\n-----END OPENSSH PRIVATE KEY-----\\n"',
    );
  });
});

describe("the storage server's values through provision", () => {
  it("keeps the signing secret and the SFTP key pair through provision's rewrite of the generated values", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    const sftp = { port: 22, knownHosts: KNOWN_HOSTS };
    const first = await ensureStorageValues(deps, randomOf(fakeToken("{{hex:64}}", "first")));
    await buildAppEnvironment(deps, plan, {}, undefined, {
      storageServer: storageServerValues(plan, first, sftp),
    });
    const second = await ensureStorageValues(deps, randomOf(fakeToken("{{hex:64}}", "second")));
    expect(second).toEqual(first);
    const environment = await buildAppEnvironment(deps, plan, {}, undefined, {
      storageServer: storageServerValues(plan, second, sftp),
    });
    expect(environment.values.app.STORAGE_SIGNING_SECRET).toBe(first.secret);
    expect(environment.values.app.STORAGE_SFTP_PRIVATE_KEY).toBe(first.sftpPrivateKey);
  });

  it("masks the signing secret and the private key in OpsCrew's text, and none of the others", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    const generated = await ensureStorageValues(deps, randomOf(fakeToken("{{hex:64}}")));
    const storageServer = storageServerValues(plan, generated, {
      port: 22,
      knownHosts: KNOWN_HOSTS,
    });
    await buildAppEnvironment(deps, plan, {}, undefined, { storageServer });
    // And a later run's, as `registerAppSecrets` fills it from what this computer keeps.
    const later = await createTestPhaseDeps({ root: deps.paths.root, env: deps.env });
    await registerAppSecrets(later, plan);
    for (const redactor of [deps.redactor, later.redactor]) {
      for (const name of ["STORAGE_SIGNING_SECRET", "STORAGE_SFTP_PRIVATE_KEY"]) {
        const value = storageServer[name] as string;
        expect(redactor.redact(`value: ${value}`)).not.toContain(value);
      }
      for (const name of [
        "STORAGE_URL",
        "STORAGE_SIGNING_KEY_ID",
        "STORAGE_SFTP_HOST",
        "STORAGE_SFTP_PORT",
        "STORAGE_SFTP_USER",
        "STORAGE_SFTP_HOST_KEY",
      ]) {
        const value = storageServer[name] as string;
        expect(redactor.redact(`value: ${value}`)).toBe(`value: ${value}`);
      }
    }
  });
});
