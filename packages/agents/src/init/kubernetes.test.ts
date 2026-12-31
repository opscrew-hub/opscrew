// Feature 111 (T11115): `opscrew init` for a Kubernetes cluster the user already runs.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { claimLocalState } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type Requirements, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordKubernetesConnection } from "../kubernetes/record";
import { createTestPhaseDeps, ScriptedRunner, testKubernetesPlan } from "../testing";
import { runInitChecks } from "./index";

const TOKEN = fakeSecret("generic-password", "init-kubernetes");
const KUBECONFIG = JSON.stringify({
  "current-context": "home",
  clusters: [{ name: "home", cluster: { server: "https://k3s.example.com:6443" } }],
  contexts: [{ name: "home", context: { cluster: "home", user: "home" } }],
  users: [{ name: "home", user: { token: TOKEN } }],
});

const REQUIREMENTS: Requirements = {
  schemaVersion: 1,
  answeredAt: "2026-12-30T12:00:00.000Z",
  expectedMonthlyUsers: "<1k",
  budgetMonthly: { amount: 10, currency: "EUR" },
  provider: "kubernetes",
  uptime: "standard",
  dataCriticality: "important",
  dnsProvider: "other",
  domain: "shop.example.com",
  keepExternalServices: {},
};

/** The checks of a project whose answers (or plan) name a cluster; `context` is the recorded one. */
async function checks(
  o: {
    context?: string;
    plan?: boolean;
    env?: Record<string, string>;
    answers?: Partial<Requirements>;
    /** The record came with the project's folder. */
    foreign?: boolean;
  } = {},
) {
  const deps = await createTestPhaseDeps({ runner: new ScriptedRunner() });
  if (o.foreign !== true) claimLocalState(deps.paths);
  const file = join(deps.paths.root, "kubeconfig");
  await writeFile(file, KUBECONFIG);
  deps.env = { ...deps.env, KUBECONFIG: file, ...o.env };
  await writeArtifact("requirements", deps.paths.files.requirements, {
    ...REQUIREMENTS,
    ...o.answers,
  });
  if (o.plan) await writeArtifact("plan", deps.paths.files.plan, testKubernetesPlan());
  if (o.context !== undefined) {
    await recordKubernetesConnection(deps.paths, {
      schemaVersion: 1,
      context: o.context,
      namespace: "shop",
      clusterKind: "k3s",
    });
  }
  const list = await runInitChecks(deps, {
    offline: true,
    services: { which: () => undefined, nodeVersion: "24.0.0" },
  });
  expect(JSON.stringify(list)).not.toContain(TOKEN);
  expect(JSON.stringify(list)).not.toContain("k3s.example.com");
  return (id: string) => list.find((check) => check.id === id);
}

describe("opscrew init for a Kubernetes cluster", () => {
  it("passes with a kubeconfig that has the chosen context, and needs no ssh or OpenTofu", async () => {
    for (const plan of [false, true]) {
      const check = await checks({ context: "home", plan });
      expect(check("provider")).toMatchObject({ title: "Your Kubernetes cluster", status: "pass" });
      expect(check("provider")?.message).toContain('context "home"');
      expect(check("ssh")?.status).toBe("skip");
      expect(check("engine")?.status).toBe("skip");
    }
  });

  it("doesn't read a record that nothing on this computer shows to be its own", async () => {
    const check = (await checks({ context: "home", foreign: true }))("provider");
    expect(check?.status).toBe("fail");
    expect(check?.message).toContain("may be someone else's");
    expect(check?.message).not.toContain('context "home"');
  });

  it("needs OpenTofu and a Cloudflare token only to create the domain's record or tunnel", async () => {
    const elsewhere = await checks({ context: "home" });
    expect(elsewhere("engine")?.status).toBe("skip");
    expect(elsewhere("cloudflare")?.status).not.toBe("fail");
    const check = await checks({ context: "home", answers: { dnsProvider: "cloudflare" } });
    expect(check("engine")?.status).toBe("fail");
    expect(check("cloudflare")?.status).toBe("fail");
    // The deploy workflow's pull request and secrets need the token of the repository's host.
    expect(check("github")?.status).toBe("fail");
  });

  it("fails when the kubeconfig lost the context, or nothing was answered here", async () => {
    const lost = (await checks({ context: "work" }))("provider");
    expect(lost).toMatchObject({ status: "fail", fix: expect.stringContaining("KUBECONFIG") });
    expect(lost?.message).toContain('no context "work"');
    const unanswered = (await checks())("provider");
    expect(unanswered).toMatchObject({
      status: "fail",
      fix: expect.stringContaining("opscrew interview"),
    });
  });

  it("passes with the variables that win over the kubeconfig", async () => {
    const check = await checks({
      env: {
        OPSCREW_K8S_SERVER: "https://k3s.example.com:6443",
        OPSCREW_K8S_CA_DATA: "ca",
        OPSCREW_K8S_TOKEN: TOKEN,
      },
    });
    expect(check("provider")).toMatchObject({ status: "pass" });
    expect(check("provider")?.message).toContain("OPSCREW_K8S_*");
  });

  it("fails with an incomplete login in the variables, naming what is missing", async () => {
    const check = await checks({
      context: "home",
      env: { OPSCREW_K8S_SERVER: "https://k3s.example.com:6443", OPSCREW_K8S_TOKEN: TOKEN },
    });
    expect(check("provider")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("OPSCREW_K8S_CA_DATA is not set"),
      fix: expect.stringContaining("unset them to use your kubeconfig"),
    });
  });
});
