// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { randomBytes } from "node:crypto";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../../__fixtures__/plans";
import { renderWorkflowFiles } from "../../workflow";
import { withBuild } from "../../workflow/__fixtures__/plans";
import {
  releaseTagMessage,
  releaseTagName,
  renderSignedRunScript,
  SIGNED_RELEASE_PROGRAM,
  SIGNED_RELEASE_SCRIPT,
  SIGNED_RELEASE_UNITS,
  type SignedReleaseServer,
  signedReleaseDir,
  signedReleaseFiles,
  signedReleaseState,
  signedReleaseUnit,
} from "./index";

/** The public half of a new Ed25519 key, as `ssh-keygen` writes it. */
function publicKey(): string {
  const type = Buffer.from("ssh-ed25519");
  const field = (data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, data]);
  };
  return `ssh-ed25519 ${Buffer.concat([field(type), field(randomBytes(32))]).toString("base64")}`;
}

const LAPTOP = publicKey();
const SPARE = publicKey();
const base = withBuild(testPlan(), "generated-dockerfile", { language: "node", version: "22" });
const unsigned: DeployPlan = DeployPlanSchema.parse({
  ...base,
  environment: { deploySource: { from: "main" }, runner: "none", secrets: "server" },
});
const signed = (more: object = {}): DeployPlan =>
  DeployPlanSchema.parse({
    ...unsigned,
    environment: {
      ...unsigned.environment,
      signedReleases: {
        keys: [
          { name: "laptop", publicKey: `${LAPTOP} me@laptop` },
          { name: "spare", publicKey: SPARE },
        ],
        ...more,
      },
    },
  });
const HOST_KEY = publicKey();
const server: SignedReleaseServer = {
  repository: "ssh://git@git.example.com:2222/team/shop.git",
  knownHosts: [`[git.example.com]:2222 ${HOST_KEY}`],
  deployment: "abcdefgh12345678",
};

describe("the files of an app's signed releases (123)", () => {
  it("writes what the plan and the server's setup say", () => {
    expect(signedReleaseFiles(signed({ buildMemoryMb: 3072 }), server)).toEqual({
      // Without the comment, which could say anything.
      allowed_signers: `laptop namespaces="git" ${LAPTOP}\nspare namespaces="git" ${SPARE}\n`,
      known_hosts: `[git.example.com]:2222 ${HOST_KEY}\n`,
      settings: [
        "repository=ssh://git@git.example.com:2222/team/shop.git",
        "environment=prod",
        "deployment=abcdefgh12345678",
        "script=opscrew/runtime/release-signed.sh",
        "build-memory=3072",
        "build-minutes=60",
        "",
      ].join("\n"),
    });
    expect(signedReleaseFiles(signed(), server).settings).toContain("\nbuild-memory=2048\n");
  });

  it.each<[string, Partial<SignedReleaseServer>]>([
    ["an address of another kind", { repository: "https://git.example.com/team/shop.git" }],
    ["an option in place of an address", { repository: "--upload-pack=touch" }],
    ["a host that is an option", { repository: "ssh://git@-oProxyCommand=x/shop.git" }],
    ["a second line in the address", { repository: "ssh://git@a.example/shop.git\ndeployment=x" }],
    ["a host key with a marker", { knownHosts: [`@cert-authority * ${HOST_KEY}`] }],
    ["a host key for every host", { knownHosts: [`* ${HOST_KEY}`] }],
    ["no host key", { knownHosts: [] }],
    ["a short id", { deployment: "abc" }],
    ["an id with a space", { deployment: "abcdefgh12345678 x" }],
  ])("refuses %s", (_, change) => {
    expect(() => signedReleaseFiles(signed(), { ...server, ...change })).toThrow();
  });

  it("refuses a plan without signed releases", () => {
    expect(() => signedReleaseFiles(unsigned, server)).toThrow("no signed releases");
  });

  it("names a tag and its text as the program reads them", () => {
    expect(releaseTagName(signed(), 12)).toBe("opscrew/shop/prod/12");
    expect(
      releaseTagMessage({
        deployment: "abcdefgh12345678",
        number: 12,
        action: "rollback",
        expires: new Date("2027-01-02T03:04:05.678Z"),
      }),
    ).toBe(
      "opscrew-release deployment=abcdefgh12345678 number=12 action=rollback expires=2027-01-02T03:04:05Z",
    );
  });

  it("starts the one program for an app each minute", () => {
    expect(signedReleaseUnit("shop", "timer")).toBe("opscrew-signed-release@shop.timer");
    const units = SIGNED_RELEASE_UNITS;
    expect(units["opscrew-signed-release@.service"]).toContain(
      `\nExecStart=${SIGNED_RELEASE_PROGRAM} %i\n`,
    );
    expect(units["opscrew-signed-release@.timer"]).toContain("\nOnUnitInactiveSec=1min\n");
  });
});

describe("the program that checks a signed release (123)", () => {
  it("is one text, with no value of an app in it", () => {
    for (const value of ["shop", "example.com", LAPTOP, "abcdefgh12345678"]) {
      expect(SIGNED_RELEASE_SCRIPT).not.toContain(value);
    }
    expect(SIGNED_RELEASE_SCRIPT).toMatch(/^#!\/bin\/sh\n/);
    expect(SIGNED_RELEASE_SCRIPT).toMatch(/\nesac\n$/);
    expect(SIGNED_RELEASE_SCRIPT).toContain(`approved=${signedReleaseDir("$app")}\n`);
    expect(SIGNED_RELEASE_SCRIPT).toContain(`state=${signedReleaseState("$app")}\n`);
  });

  it("gives the repository's text to no shell, and has no eval", () => {
    expect(SIGNED_RELEASE_SCRIPT).not.toMatch(/\beval\b|\bsource\b|^\s*\. /m);
  });
});

describe("release-signed.sh (123)", () => {
  it("is in the repository only when the plan has signed releases", () => {
    const names = (plan: DeployPlan) =>
      renderWorkflowFiles(plan, testContext()).map(({ path }) => path);
    expect(names(unsigned)).toEqual(["opscrew/runtime/release.sh"]);
    expect(names(signed())).toEqual([
      "opscrew/runtime/release.sh",
      "opscrew/runtime/release-signed.sh",
    ]);
    expect(renderWorkflowFiles(signed(), testContext())[0].content).toBe(
      renderWorkflowFiles(unsigned, testContext())[0].content,
    );
  });

  it("takes the build's limits from the server, not from its own commit's plan", () => {
    const script = renderSignedRunScript(signed({ buildMemoryMb: 3072 })).content;
    expect(script).toBe(renderSignedRunScript(signed()).content);
    expect(script).not.toContain("3072");
    expect(script).toContain("memory=${BUILD_MEMORY}m");
    expect(script).toContain('timeout -k 30 "$((${BUILD_MINUTES} * 60))" docker buildx build');
  });

  it("names a setting of the plan where the build needs more, not an option", () => {
    const script = renderSignedRunScript(signed()).content;
    expect(script).toContain("signedReleases.buildMemoryMb");
    expect(script).not.toContain("a higher --build-memory");
  });
});
