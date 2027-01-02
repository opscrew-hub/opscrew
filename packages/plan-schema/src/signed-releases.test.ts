// Feature 123: `environment.signedReleases`, the public keys that may sign a release (T12309, FR-12309).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";
import { CICD_HOSTS, CICD_PROVIDERS } from "./cicd-hosts";
import { type DeployPlan, DeployPlanSchema, parseArtifact, serializeArtifact } from "./index";
import { SIGNING_KEY_TYPES, signingKeyBody } from "./signed-releases";

const FIXTURE = new URL("./__fixtures__/plan.yaml", import.meta.url);

/** A public key line of `type` with `fields` after its type, as `ssh-keygen` writes it. */
function publicKey(type: string, ...fields: Buffer[]): string {
  const parts = [Buffer.from(type), ...fields].flatMap((field) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(field.length);
    return [length, field];
  });
  return `${type} ${Buffer.concat(parts).toString("base64")}`;
}
const ed25519 = () => publicKey("ssh-ed25519", randomBytes(32));
const rsa = (bits: number) =>
  publicKey(
    "ssh-rsa",
    Buffer.from([1, 0, 1]),
    // A zero byte goes before a number whose first bit is set.
    Buffer.concat([Buffer.from([0, 0x80]), randomBytes(bits / 8 - 1)]),
  );

let base: DeployPlan;
beforeAll(async () => {
  base = parseArtifact("plan", await readFile(FIXTURE, "utf8"), "plan.yaml");
});
const withKeys = (keys: unknown, environment: object = {}, edit: object = {}) => ({
  ...base,
  ...edit,
  environment: {
    deploySource: { from: "main" },
    runner: "none",
    secrets: "server",
    ...environment,
    signedReleases: { keys },
  },
});
function issues(plan: unknown): { path: string; message: string }[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map(({ path, message }) => ({ path: path.join("."), message }));
}

describe("environment.signedReleases (123, FR-12309)", () => {
  it("keeps the list of public keys, each with a name, in the plan's file", () => {
    const keys = [
      { name: "laptop", publicKey: `${ed25519()} me@laptop` },
      { name: "security-key-2", publicKey: ed25519() },
    ];
    const plan = DeployPlanSchema.parse(withKeys(keys));
    expect(plan.environment?.signedReleases).toEqual({ keys });
    expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);
  });

  it("takes every kind of key OpenSSH signs with, and no comment counts", () => {
    for (const type of SIGNING_KEY_TYPES) {
      const key = type === "ssh-rsa" ? rsa(3072) : publicKey(type, randomBytes(40));
      expect(issues(withKeys([{ name: "a", publicKey: key }])), type).toEqual([]);
      expect(signingKeyBody(`${key} some comment`)).toBe(key);
    }
  });

  it("refuses a private key and never repeats it", () => {
    const secret = randomBytes(48).toString("base64");
    const edge = (word: string) => `-----${word} OPENSSH ${["PRIVATE", "KEY"].join(" ")}-----`;
    for (const key of [
      `${edge("BEGIN")}\n${secret}\n${edge("END")}\n`,
      `${edge("BEGIN")}${secret}`,
    ]) {
      const result = DeployPlanSchema.safeParse(withKeys([{ name: "laptop", publicKey: key }]));
      const [found, ...rest] = result.error?.issues ?? [];
      expect(rest).toEqual([]);
      expect(found?.path.join(".")).toBe("environment.signedReleases.keys.0.publicKey");
      expect(found?.message).toContain("is a private key");
      expect(JSON.stringify(result.error)).not.toContain(secret);
      let read: (Error & { hint?: string }) | undefined;
      try {
        parseArtifact("plan", planFile(key), "plan.yaml");
      } catch (error) {
        read = error as Error;
      }
      expect(read).toBeDefined();
      const said = `${read?.message} ${read?.hint} ${JSON.stringify(read)}`;
      expect(said).toContain("is a private key");
      expect(said).not.toContain(secret);
    }
  });

  it.each([
    ["nothing", () => ""],
    ["another text", () => "my key"],
    ["a cut key", () => ed25519().slice(0, -8)],
    ["a key of another type than it says", () => ed25519().replace("ssh-ed25519", "ssh-rsa")],
    ["two keys", () => `${ed25519()}\n${ed25519()}`],
    ["options before the key", () => `cert-authority ${ed25519()}`],
    ["a key that ends its line in the list", () => `${ed25519()} x\r\n* ${ed25519()}`],
  ])("refuses %s as no public key", (_what, key) => {
    const [found] = issues(withKeys([{ name: "laptop", publicKey: key() }]));
    expect(found?.message).toContain("is not an SSH public key");
  });

  it("refuses keys that are too weak, and certificates", () => {
    const first = (publicKey: string) => issues(withKeys([{ name: "a", publicKey }]))[0]?.message;
    expect(first(rsa(1024))).toContain("fewer than 2048 bits");
    for (const type of ["ssh-dss", "ssh-ed25519-cert-v01@openssh.com"]) {
      expect(first(publicKey(type, randomBytes(32)))).toContain("can't sign releases");
    }
  });

  it("refuses a name that would name other keys, and the same name or key twice", () => {
    for (const name of [
      "*",
      "a,b",
      "!laptop",
      "a b",
      "Laptop",
      "-laptop",
      "",
      "a\n",
      "a".repeat(41),
    ]) {
      const [found] = issues(withKeys([{ name, publicKey: ed25519() }]));
      expect(found?.path, name).toBe("environment.signedReleases.keys.0.name");
    }
    const key = ed25519();
    expect(
      issues(
        withKeys([
          { name: "laptop", publicKey: key },
          { name: "laptop", publicKey: ed25519() },
          { name: "desk", publicKey: `${key} again` },
        ]),
      ),
    ).toEqual([
      expect.objectContaining({ path: "environment.signedReleases.keys.1.name" }),
      expect.objectContaining({ path: "environment.signedReleases.keys.2.publicKey" }),
    ]);
    expect(issues(withKeys([]))[0]?.message).toContain("at least one public key");
  });

  it("goes only with runner: none", () => {
    for (const runner of ["github", "server", "host"]) {
      const host = runner === "host" ? { runnerHost: { name: "builder", arch: "amd64" } } : {};
      const found = issues(withKeys([{ name: "a", publicKey: ed25519() }], { runner, ...host }));
      const mine = found.filter(({ path }) => path === "environment.signedReleases");
      expect(mine, runner).toHaveLength(1);
      expect(mine[0]?.message).toContain('needs environment.runner "none"');
    }
  });

  it("goes only with a Git host that gives the server a key to read with, and says why", () => {
    const registries: Record<string, object> = {
      "azure-pipelines": { registry: "ghcr", registryHost: "ghcr.io/acme" },
      "bitbucket-pipelines": { registry: "bitbucket-packages" },
    };
    const refused = CICD_PROVIDERS.filter((provider) => {
      const { registry: _registry, workflowPath: _path, ...cicd } = base.cicd;
      const found = issues(
        withKeys(
          [{ name: "a", publicKey: ed25519() }],
          {},
          {
            cicd: { ...cicd, provider, ...registries[provider] },
          },
        ),
      );
      const { platform, noReadKey } = CICD_HOSTS[provider];
      expect(found, provider).toEqual(
        noReadKey === undefined
          ? []
          : [
              {
                path: "environment.signedReleases",
                message: expect.stringContaining(`on ${platform}: ${noReadKey}`),
              },
            ],
      );
      return found.length > 0;
    });
    expect(refused).toEqual(["azure-pipelines", "bitbucket-pipelines"]);
  });
});

/** The plan's file as a user would write it, with `key` in the place of the public key. */
function planFile(key: string): string {
  const good = ed25519();
  const plan = DeployPlanSchema.parse(withKeys([{ name: "laptop", publicKey: good }]));
  return serializeArtifact("plan", plan).replace(good, JSON.stringify(key));
}
