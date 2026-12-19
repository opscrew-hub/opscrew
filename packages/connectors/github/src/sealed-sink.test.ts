import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import sodium from "libsodium-wrappers";
import { describe, expect, it } from "vitest";
import { createSealedSecretSink } from "./sealed-sink";

async function generateKeyPair() {
  await sodium.ready;
  const kp = sodium.crypto_box_keypair();
  return {
    publicKey: sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL),
    publicKeyBytes: kp.publicKey,
    privateKeyBytes: kp.privateKey,
  };
}

describe("createSealedSecretSink (Feature 041)", () => {
  it("seals repo and environment secrets with libsodium crypto_box_seal and registers plaintext with redactor", async () => {
    const repoKp = await generateKeyPair();
    const envKp = await generateKeyPair();
    const redactor = new Redactor();
    const sink = createSealedSecretSink(
      {
        repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey },
        environment: { name: "production", keyId: "env-key-2", publicKey: envKp.publicKey },
      },
      redactor,
    );

    const recoverySecret = fakeSecret("generic-password");
    const appEnvSecret = `DATABASE_URL=postgres://app:${fakeSecret("generic-password")}@db/app\nKEY=val`;

    const repoEntry = await sink.seal("OPSCREW_RECOVERY_KEY", recoverySecret, { kind: "repo" });
    const envEntry = await sink.seal("OPSCREW_APP_ENV", appEnvSecret, {
      kind: "environment",
      environment: "production",
    });

    expect(repoEntry.keyId).toBe("repo-key-1");
    expect(envEntry.keyId).toBe("env-key-2");
    expect(JSON.stringify(sink.entries())).not.toContain(recoverySecret);
    expect(JSON.stringify(sink.entries())).not.toContain(appEnvSecret);
    expect(redactor.redact(`leaked ${recoverySecret}`)).not.toContain(recoverySecret);

    const openRepo = sodium.to_string(
      sodium.crypto_box_seal_open(
        sodium.from_base64(repoEntry.encryptedValue, sodium.base64_variants.ORIGINAL),
        repoKp.publicKeyBytes,
        repoKp.privateKeyBytes,
      ),
    );
    const openEnv = sodium.to_string(
      sodium.crypto_box_seal_open(
        sodium.from_base64(envEntry.encryptedValue, sodium.base64_variants.ORIGINAL),
        envKp.publicKeyBytes,
        envKp.privateKeyBytes,
      ),
    );
    expect(openRepo).toBe(recoverySecret);
    expect(openEnv).toBe(appEnvSecret);
  });

  it("refuses environment secret sealing when no environment key was provided", async () => {
    const repoKp = await generateKeyPair();
    const sink = createSealedSecretSink(
      { repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey } },
      new Redactor(),
    );

    await expect(
      sink.seal("OPSCREW_APP_ENV", fakeSecret("generic-password"), {
        kind: "environment",
        environment: "production",
      }),
    ).rejects.toThrow(/no environment secrets public key/);
  });

  it("deduplicates repeated writes to the same secret name and place", async () => {
    const repoKp = await generateKeyPair();
    const sink = createSealedSecretSink(
      { repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey } },
      new Redactor(),
    );

    const first = fakeSecret("generic-password");
    const second = fakeSecret("generic-password");
    await sink.seal("OPSCREW_RECOVERY_KEY", first, { kind: "repo" });
    await sink.seal("OPSCREW_RECOVERY_KEY", second, { kind: "repo" });

    expect(sink.entries()).toHaveLength(1);
    const firstEntry = sink.entries()[0];
    expect(firstEntry).toBeDefined();
    const decrypted = sodium.to_string(
      sodium.crypto_box_seal_open(
        sodium.from_base64(firstEntry?.encryptedValue ?? "", sodium.base64_variants.ORIGINAL),
        repoKp.publicKeyBytes,
        repoKp.privateKeyBytes,
      ),
    );
    expect(decrypted).toBe(second);
  });

  it("tracks secret deletions via recordDelete and requires environment name when environment key is set", async () => {
    const repoKp = await generateKeyPair();
    const envKp = await generateKeyPair();
    expect(() =>
      createSealedSecretSink(
        {
          repo: { keyId: "repo-1", publicKey: repoKp.publicKey },
          environment: { name: "   ", keyId: "env-1", publicKey: envKp.publicKey },
        },
        new Redactor(),
      ),
    ).toThrow(/Environment name is required/);

    const sink = createSealedSecretSink(
      {
        repo: { keyId: "repo-1", publicKey: repoKp.publicKey },
        environment: { name: "production", keyId: "env-1", publicKey: envKp.publicKey },
      },
      new Redactor(),
    );
    await sink.seal("OLD_SECRET", fakeSecret("generic-password"), {
      kind: "environment",
      environment: "production",
    });
    sink.recordDelete("OLD_SECRET", { kind: "environment", environment: "production" });
    expect(sink.entries()).toHaveLength(0);
    expect(sink.deletedEntries()).toEqual([
      { name: "OLD_SECRET", place: { kind: "environment", environment: "production" } },
    ]);
  });
  describe("another repository's place (feature 095)", () => {
    const place = { kind: "repository" as const, repository: "octo-org/second-game" };

    it("seals only to that repository's key, and keeps one entry per name and place", async () => {
      const repoKp = await generateKeyPair();
      const otherKp = await generateKeyPair();
      const redactor = new Redactor();
      const sink = createSealedSecretSink(
        {
          repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey },
          repository: { ...place, keyId: "other-key-3", publicKey: otherKp.publicKey },
        },
        redactor,
      );
      const facts = `{"address":"192.0.2.10","note":"${fakeSecret("generic-password")}"}`;
      await sink.seal("OPSCREW_SHARED_SERVER", `${facts} `, place);
      const entry = await sink.seal("OPSCREW_SHARED_SERVER", facts, place);

      expect(sink.entries()).toEqual([entry]);
      expect(entry.keyId).toBe("other-key-3");
      expect(entry.place).toEqual(place);
      expect(JSON.stringify(sink.entries())).not.toContain("192.0.2.10");
      const opened = sodium.to_string(
        sodium.crypto_box_seal_open(
          sodium.from_base64(entry.encryptedValue, sodium.base64_variants.ORIGINAL),
          otherKp.publicKeyBytes,
          otherKp.privateKeyBytes,
        ),
      );
      expect(opened).toBe(facts);

      sink.recordDelete("OPSCREW_SHARED_SERVER", place);
      expect(sink.entries()).toEqual([]);
      expect(sink.deletedEntries()).toEqual([{ name: "OPSCREW_SHARED_SERVER", place }]);
    });

    it("refuses a repository whose key wasn't passed, or another repository's", async () => {
      const repoKp = await generateKeyPair();
      const otherKp = await generateKeyPair();
      const without = createSealedSecretSink(
        { repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey } },
        new Redactor(),
      );
      await expect(without.seal("OPSCREW_SHARED_SERVER", "facts", place)).rejects.toThrow(
        /no secrets public key of that repository/,
      );
      const other = createSealedSecretSink(
        {
          repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey },
          repository: {
            repository: "octo-org/another-app",
            keyId: "other-key-3",
            publicKey: otherKp.publicKey,
          },
        },
        new Redactor(),
      );
      await expect(other.seal("OPSCREW_SHARED_SERVER", "facts", place)).rejects.toThrow(
        /octo-org\/second-game/,
      );
      expect(other.entries()).toEqual([]);
    });

    it("tells a repository place from the repo and environment places", async () => {
      const repoKp = await generateKeyPair();
      const otherKp = await generateKeyPair();
      const sink = createSealedSecretSink(
        {
          repo: { keyId: "repo-key-1", publicKey: repoKp.publicKey },
          repository: { ...place, keyId: "other-key-3", publicKey: otherKp.publicKey },
        },
        new Redactor(),
      );
      await sink.seal("SAME_NAME", "one", { kind: "repo" });
      await sink.seal("SAME_NAME", "two", place);
      expect(sink.entries().map((entry) => entry.place)).toEqual([{ kind: "repo" }, place]);
    });
  });
});
