/**
 * An app its user releases (`environment.runner: none`, feature 123) on a server its user owns: it is
 * alone there, its record says so to the next app, and its old runner goes in a plan of its own.
 */
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { inspectHost } from "./inspect";
import { planHost, planRunner } from "./plan";
import { appRecord } from "./steps";
import type { DesiredHost } from "./types";

const DEPLOY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDeployKeyForReleasedAppTests00000000000 deploy@opscrew";
const REPOSITORY = "https://github.com/acme/shop";

const host = (overrides: Partial<DesiredHost> = {}): DesiredHost => ({
  app: "shop",
  projectId: "proj-shop",
  repositoryUrl: REPOSITORY,
  hostnames: ["shop.example.com"],
  services: [],
  memoryMb: 512,
  admin: { user: "root", isRoot: true },
  deploy: { user: "deploy", publicKey: DEPLOY_KEY },
  sshPort: 22,
  hostKeyType: "ssh-ed25519",
  access: "public",
  ...overrides,
});

const record = (app: string, releasedByUser?: true) => ({
  name: app,
  record: appRecord({
    app,
    projectId: `proj-${app}`,
    access: "public",
    hostnames: [`${app}.example.org`],
    services: [],
    memoryMb: 512,
    deployKey: DEPLOY_KEY,
    releasedByUser,
  }),
});

const RUNNER = {
  app: "shop",
  registered: true,
  active: true,
  unitCurrent: true,
  version: "2.330.0",
  label: "opscrew-shop",
  repositoryUrl: REPOSITORY,
};

describe("an app its user releases", () => {
  it("is refused beside another app, and so is another app beside it", async () => {
    const facts = await inspectHost(new FakeHost());
    const codes = (apps: typeof facts.apps, desired: DesiredHost) =>
      planHost({ ...facts, apps }, desired, "opscrew provision").findings.map((f) => f.code);
    expect(codes([record("blog")], host({ releasedByUser: true }))).toContain(
      "released-app-not-alone",
    );
    expect(codes([record("blog", true)], host())).toContain("released-app-here");
    expect(codes([record("blog")], host())).toEqual([]);
    expect(codes([], host({ releasedByUser: true }))).toEqual([]);
  });

  it("has a record that says so, and every other app's has no word of it", async () => {
    const facts = await inspectHost(new FakeHost());
    const params = (desired: DesiredHost) =>
      planHost(facts, desired, "opscrew provision").steps.find((step) => step.id === "app-record")
        ?.params;
    expect(params(host({ releasedByUser: true }))?.releasedByUser).toBe(true);
    expect(JSON.stringify(params(host()))).not.toContain("releasedByUser");
  });

  it("keeps its old runner until a plan takes it away", async () => {
    const facts = { ...(await inspectHost(new FakeHost())), runners: [RUNNER] };
    const ids = (desired: DesiredHost) =>
      planHost(facts, desired, "opscrew provision")
        .steps.map((step) => step.id)
        .filter((id) => id.includes("runner"));
    expect(ids(host({ releasedByUser: true, keepsRunner: true }))).toEqual([]);
    expect(ids(host({ releasedByUser: true }))).toEqual(["github-runner"]);

    const cloud = { ...facts, prepared: true };
    const input = { app: "shop", drillImage: `postgres:17@sha256:${"d".repeat(64)}` };
    expect(planRunner(cloud, { ...input, keepsRunner: true }).steps).toEqual([]);
    expect(planRunner(cloud, input).steps.map((step) => step.id)).toContain("github-runner");
  });
});
