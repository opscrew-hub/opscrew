// `opscrew destroy` for an app in the user's cluster beyond its namespace (feature 111, T11116 and
// T11117): what OpsCrew made at Cloudflare and the pipeline's secrets on GitHub. The cluster,
// GitHub, Cloudflare and the engine are fakes; what goes in the namespace itself is in
// `../kubernetes/mutations.test.ts`.
import type { ResourceChange } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { provisionKubernetes } from "../provision/kubernetes";
import { runProvision } from "../provision/run";
import { deleteTunnelIn, fakeTunnelApi } from "../shared/__fixtures__/tunnel";
import {
  clusterRecordPlanJson,
  clusterTunnelPlanJson,
  FakeK8sCluster,
  kubernetesProject,
  testKubernetesPlan,
  writeFakeState,
} from "../testing";
import { plansOnly } from "./__fixtures__/plan-only";
import { runDestroy } from "./run";

/** A public load balancer's address (documentation addresses count as private). */
const INGRESS_IPV4 = "93.184.216.34";

const change = (module: string, type: string, name: string): ResourceChange => ({
  address: `module.${module}.${type}.${name}`,
  type,
  name,
  provider: "registry.opentofu.org/cloudflare/cloudflare",
  action: "create",
});

/** A deployed app with its domain on Cloudflare, and what a later teardown does, in order. */
async function deployed(tunnel: boolean) {
  const base = testKubernetesPlan({
    domain: "shop.example.com",
    dnsProvider: "cloudflare",
    ...(tunnel && { tunnel: "cloudflare" }),
  });
  const plan = DeployPlanSchema.parse({ ...base, dns: { ...base.dns, proxied: tunnel } });
  const project = await kubernetesProject({
    plan,
    env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
    cluster: new FakeK8sCluster({ namespace: "shop-prod", ingressAddress: { ip: INGRESS_IPV4 } }),
    engine: tunnel
      ? {
          planJson: clusterTunnelPlanJson(plan),
          changes: [change("tunnel", "cloudflare_zero_trust_tunnel_cloudflared", "this")],
          outputs: {
            url: "https://shop.example.com",
            tunnel_id: "tunnel-app",
            tunnel_token: fakeSecret("generic-password", "tunnel"),
          },
        }
      : {
          planJson: clusterRecordPlanJson(plan, INGRESS_IPV4),
          changes: [change("dns", "cloudflare_dns_record", "app")],
          outputs: { url: "https://shop.example.com" },
        },
  });
  const { deps, services, cluster, handler } = project;
  await runProvision(deps, { publicImage: true, services });
  handler.requests.length = 0;
  // What the engine keeps, and plans once the app goes.
  await writeFakeState(deps.paths);
  const { scenario } = project.engine;
  scenario.changes = scenario.changes?.map((made) => ({ ...made, action: "delete" }));
  const events: string[] = [];
  const running = () => cluster.get("apps/v1", "Deployment", "shop-cloudflared") !== undefined;
  deleteTunnelIn(project.engine, events, (options) => tunnel && options?.destroy === true);
  deps.fetch = fakeTunnelApi({ events, connectorRunning: running, closeAfter: 1 }).fetch;
  const apply = project.engine.apply.bind(project.engine);
  project.engine.apply = async (...args) => {
    events.push(cluster.get("apps/v1", "Deployment", "shop-web") ? "app runs" : "app gone");
    return apply(...args);
  };
  // The fake has the calls a removal makes too.
  return { ...project, services: { ...services, github: project.github }, events };
}

/** A restore's hold on the app, whoever took it, as the cluster has it. */
function hold(cluster: FakeK8sCluster) {
  cluster.put({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: "shop-hold",
      labels: {
        "app.kubernetes.io/managed-by": "opscrew",
        "opscrew.dev/app": "shop",
        "opscrew.dev/env": "prod",
        "opscrew.dev/component": "hold",
      },
    },
    data: { held: "restore" },
  });
}

describe.skipIf(!findExecutable("git"))("destroy for a Kubernetes cluster", () => {
  it("removes the record first, then the namespace's resources and GitHub's secrets", async () => {
    const { deps, services, handler, events, github, cluster } = await deployed(false);
    expect([...github.secrets.keys(), ...github.environments.keys()]).not.toEqual([]);
    const result = await runDestroy(deps, { services, confirm: async () => true });

    expect(handler.requests.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["iac-apply", "k8s-apply", "github-secrets"]),
    );
    expect(events).toEqual(["app runs", "iac-apply"]);
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeUndefined();
    expect(result.secretsRemoved).toEqual(expect.arrayContaining(["OPSCREW_K8S_TOKEN"]));
    const left = [github.secrets, ...github.environments.values()].flatMap((s) => [...s.keys()]);
    expect(left.filter((name) => name.startsWith("OPSCREW_K8S"))).toEqual([]);
  });

  it("removes a tunnel only after its connector in the namespace has stopped", async () => {
    const { deps, services, events, cluster } = await deployed(true);
    await runDestroy(deps, { services, confirm: async () => true });
    expect(cluster.get("apps/v1", "Deployment", "shop-cloudflared")).toBeUndefined();
    expect(events).toEqual(["poll", "poll", "app gone", "iac-apply"]);
  });

  it("changes and records nothing with --plan-only, whatever is left", async () => {
    const { deps, services, events, cluster, github, engine, handler } = await deployed(false);
    const left = () => ({
      events: [...events],
      app: cluster.get("apps/v1", "Deployment", "shop-web") !== undefined,
      secrets: [...github.secrets.keys()],
      asked: handler.requests.length,
    });
    let before = left();
    const asked: string[][] = [];
    const planOnly = () =>
      plansOnly(deps.paths.root, () =>
        runDestroy(deps, {
          services,
          planOnly: true,
          confirm: async ({ resources }) => {
            asked.push(resources.map(({ type }) => type));
            return false;
          },
        }),
      );
    await planOnly();
    expect(asked).toEqual([expect.arrayContaining(["Deployment", "cloudflare_dns_record"])]);
    expect(left()).toEqual(before);

    // Removed by hand since: nothing is left to ask about, and the records stay as well.
    engine.scenario.changes = [];
    cluster.objects.clear();
    before = left();
    await planOnly();
    expect(asked).toHaveLength(1);
    expect(left()).toEqual(before);
    expect(deps.reporter.text()).toContain("Nothing is left to delete.");
  });

  it("deletes no record once another computer's restore holds the app", async () => {
    const { deps, services, events, cluster } = await deployed(false);
    const confirm = async () => {
      hold(cluster);
      return true;
    };
    await expect(runDestroy(deps, { services, confirm })).rejects.toThrow(
      /A restore holds shop .* so nothing was deleted\./,
    );
    expect(events).toEqual([]);
  });

  it("changes nothing when the teardown isn't confirmed", async () => {
    const { deps, services, events, cluster, github } = await deployed(false);
    const before = [...github.secrets.keys()];
    await expect(runDestroy(deps, { services, confirm: async () => false })).rejects.toThrow(
      /not confirmed/,
    );
    expect(events).toEqual([]);
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeDefined();
    expect([...github.secrets.keys()]).toEqual(before);
  });
});

describe("destroy with a database in the namespace", () => {
  const DB = "shop-db-db";
  /** An app with its database, and teardowns of it. */
  async function withDatabase() {
    const plan = testKubernetesPlan({ database: { sizeGb: 10 } });
    const project = await kubernetesProject({ plan });
    const { deps, cluster, handler } = project;
    const services = { ...project.services, github: project.github };
    await provisionKubernetes(deps, plan, { services });
    handler.requests.length = 0;
    const has = (kind: string) => cluster.get("v1", kind, DB) !== undefined;
    const destroy = (options: Parameters<typeof runDestroy>[1] = {}) =>
      runDestroy(deps, { services, confirm: async () => true, ...options });
    return {
      ...project,
      has,
      destroy,
      approval: () => handler.requests.find(({ kind }) => kind === "k8s-apply")?.details ?? "",
    };
  }

  it("keeps the volume and its passwords, names both, and says how they go", async () => {
    const { has, destroy, approval, cluster } = await withDatabase();
    const { destroyed, remaining } = await destroy();
    expect(cluster.get("apps/v1", "StatefulSet", DB)).toBeUndefined();
    expect([has("PersistentVolumeClaim"), has("Secret")]).toEqual([true, true]);
    expect(destroyed.map(({ type }) => type)).not.toContain("PersistentVolumeClaim");
    expect(approval()).toContain(`Stays: PersistentVolumeClaim/${DB} and Secret/${DB}.`);
    const text = remaining.join("\n");
    expect(text).toContain(`PersistentVolumeClaim/${DB} and Secret/${DB}`);
    expect(text).toContain("`opscrew destroy --delete-data`");
    expect(text).toContain("deleting the namespace deletes its volume too");
    expect(text).not.toContain("outside the cluster");
  });

  it("deletes them only with --delete-data, in an approval that names the volume", async () => {
    const { has, destroy, handler } = await withDatabase();
    let warning: string | undefined;
    const { destroyed, remaining } = await destroy({
      deleteData: true,
      confirm: async (preview) => {
        warning = preview.dataWarning;
        expect(preview.confirmPrompt).toContain("with the data of its databases");
        expect(preview.resources.map(({ address }) => address)).toContain(
          `PersistentVolumeClaim/${DB}`,
        );
        return true;
      },
    });
    expect([has("PersistentVolumeClaim"), has("Secret")]).toEqual([false, false]);
    expect(destroyed.map(({ address }) => address)).toContain(`PersistentVolumeClaim/${DB}`);
    expect(warning).toMatch(new RegExp(`the volume "${DB}" \\(uid .+\\)`));
    expect(warning).toContain("RECLAIMPOLICY");
    expect(warning).toContain("The plan keeps no copy of the data");
    const asked = handler.requests.find(({ kind }) => kind === "k8s-apply");
    expect(asked).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(asked?.details).toContain(warning);
    expect(remaining.join("\n")).not.toContain(DB);
  });

  it.each([false, true])(
    "names the data a restore set aside on the volume (--delete-data: %s)",
    async (deleteData) => {
      const { destroy, approval, cluster } = await withDatabase();
      const volume = cluster.get("v1", "PersistentVolumeClaim", DB);
      if (volume !== undefined) {
        volume.metadata.annotations = { "opscrew.dev/set-aside": "before_1" };
      }
      const { remaining } = await destroy({ deleteData });
      const named = `The volume "${DB}" may also hold the data from before a restore that didn't end, as "before_1".`;
      expect(approval()).toContain(named);
      expect(remaining.join("\n").includes(named)).toBe(!deleteData);
    },
  );

  it.each([false, true])(
    "keeps the passwords an unfinished rotation left, and says whose it may be (--delete-data: %s)",
    async (deleteData) => {
      const { destroy, cluster } = await withDatabase();
      const { metadata } = cluster.get("v1", "Secret", DB) ?? {};
      const labels = { ...metadata?.labels, "opscrew.dev/component": "passwords" };
      cluster.put({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "shop-passwords", namespace: "shop-prod", labels },
        data: { "db.TO_POSTGRES_PASSWORD": "", "db.FROM_POSTGRES_PASSWORD": "" },
      });
      const { remaining } = await destroy({ deleteData });
      const kept = cluster.get("v1", "Secret", "shop-passwords") !== undefined;
      expect(kept).toBe(!deleteData);
      expect(remaining.join("\n").includes("A rotation of db may be unfinished")).toBe(kept);
    },
  );

  it("deletes later what an earlier destroy kept", async () => {
    const { has, destroy } = await withDatabase();
    await destroy();
    await destroy({ deleteData: true });
    expect([has("PersistentVolumeClaim"), has("Secret")]).toEqual([false, false]);
  });

  it("asks nothing while a restore holds the app", async () => {
    const { has, destroy, cluster, handler } = await withDatabase();
    hold(cluster);
    await expect(destroy({ deleteData: true })).rejects.toThrow("A restore holds shop (prod)");
    expect(handler.requests).toEqual([]);
    expect(has("PersistentVolumeClaim")).toBe(true);
  });

  it("deletes nothing when the name isn't typed", async () => {
    const { has, destroy, cluster } = await withDatabase();
    await expect(destroy({ deleteData: true, confirm: async () => false })).rejects.toThrow(
      /not confirmed/,
    );
    expect(has("PersistentVolumeClaim")).toBe(true);
    expect(cluster.get("apps/v1", "StatefulSet", DB)).toBeDefined();
  });
});
