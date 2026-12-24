import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { evaluateMailServerPolicies } from "./mail-server";

const PLAN = {
  target: {
    provider: "hetzner",
    mode: "vps-compose",
    location: "fsn1",
    serverType: "cx32",
    backups: true,
  },
  dns: { provider: "cloudflare", domain: "mail.example.com", proxied: false },
  mailServer: {
    runtime: "mailcow",
    hostname: "mail.example.com",
    domain: "example.com",
    timezone: "UTC",
  },
} as unknown as DeployPlan;
const OWN = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };

const failed = (edit: object) =>
  evaluateMailServerPolicies({ ...PLAN, ...edit } as unknown as DeployPlan)
    .filter(({ passed }) => !passed)
    .map(({ policyId }) => policyId);

describe("evaluateMailServerPolicies (103)", () => {
  it("has nothing for a plan without a mail server (SC-10304)", () => {
    expect(evaluateMailServerPolicies({ ...PLAN, mailServer: undefined })).toEqual([]);
  });

  it("passes a mail server on its own server, and says what its containers can do", () => {
    expect(failed({})).toEqual([]);
    const [dedicated] = evaluateMailServerPolicies(PLAN);
    expect(dedicated?.severity).toBe("critical");
    expect(dedicated?.message).toContain("runs as root");
    expect(dedicated?.message).toContain("can control the whole server");
  });

  it.each([
    ["a shared server", { target: { ...OWN, shares: { app: "shop", provider: "hetzner" } } }],
    ["another app's ports", { target: { ...OWN, sharedPorts: [{ app: "game", port: 2001 }] } }],
    ["another app's website", { target: { ...OWN, sharedWeb: "cloudflare" } }],
    ["a Swarm", { target: { ...OWN, swarm: { runtime: "swarm" } } }],
    ["a CI runner", { environment: { name: "prod", runner: "server" } }],
    ["a service", { services: [{ name: "db" }] }],
    ["a managed cloud", { target: { provider: "aws" } }],
  ])("refuses %s", (_what, edit) => {
    expect(failed(edit)).toEqual(["mail-server-dedicated"]);
  });

  it("refuses records behind a proxy", () => {
    expect(failed({ dns: { ...PLAN.dns, proxied: true } })).toEqual(["mail-server-dns-direct"]);
  });
});
