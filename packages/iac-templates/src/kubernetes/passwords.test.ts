/*
 * The Job that changes a database's passwords in the cluster (feature 125, D6). What it does in a
 * real database is `rotate/kubernetes.docker.test.ts` in `@opscrew/agents`.
 */
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, type PlanService } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { asKubernetesRuns, testPlan, testServices } from "../__fixtures__/plans";
import { serviceSecrets } from "../catalog";
import { scramVerifier } from "../catalog/scram";
import { databasesIn, k8sDatabaseName, k8sPasswordsSecret, renderPasswordsJob } from "./index";

const base = testPlan({ postgres: false, domain: "shop.example.com" });
const plan = DeployPlanSchema.parse({
  ...base,
  deploy: { ...base.deploy, snapshots: undefined },
  services: testServices({ postgres: true }).map((service) => ({
    ...service,
    options: { logins: "separate" },
  })),
  externalServices: [],
  target: {
    provider: "kubernetes",
    mode: "kubernetes",
    namespace: "shop-prod",
    clusterKind: "k3s",
    databaseVolumes: { db: { sizeGb: 20 } },
  },
});
const service = plan.services[0] as PlanService;
const passwords = (side: string) =>
  Object.fromEntries(
    serviceSecrets(service).map(({ name }) => [
      name,
      fakeSecret("generic-password", `${side} ${name}`),
    ]),
  );

interface Container {
  image: string;
  command: string[];
  env: { name: string; valueFrom: { secretKeyRef: { name: string; key: string } } }[];
}
const jobOf = (images = {}) => {
  const job = renderPasswordsJob(plan, [service], images);
  const { template } = job.spec as unknown as { template: { spec: { containers: Container[] } } };
  return { job, container: template.spec.containers[0] as Container };
};

describe("the Job that changes a database's passwords", () => {
  it("reads both passwords of every login from the one-time Secret, and shows none", () => {
    const [from, to] = [passwords("old"), passwords("new")];
    const secret = k8sPasswordsSecret(plan, [{ service, from, to }]);
    const { job, container } = jobOf();
    expect(container.env.map(({ valueFrom }) => valueFrom.secretKeyRef.key).sort()).toEqual(
      Object.keys(secret.values).sort(),
    );
    for (const { valueFrom } of container.env) {
      expect(valueFrom.secretKeyRef.name).toBe(secret.name);
    }
    const sent = Object.values(to).map((value) => scramVerifier(value));
    expect(Object.values(secret.values).sort()).toEqual(
      [...Object.values(from), ...Object.values(to), ...sent].sort(),
    );
    expect(databasesIn(Object.keys(secret.values))).toEqual([service.name]);
    for (const value of Object.values(secret.values)) {
      expect(JSON.stringify(job)).not.toContain(value);
    }
  });

  it("changes them all at once at the database's Service, in the image that runs", () => {
    const image = `postgres:17.99-alpine@sha256:${"ab".repeat(32)}`;
    const { container } = jobOf({ db: image });
    expect(container.image).toBe(image);
    const script = asKubernetesRuns(container.command.at(-1) ?? "");
    expect(script).toContain(`-h ${k8sDatabaseName(plan, service)} `);
    expect(script.match(/ALTER ROLE/g)).toHaveLength(container.env.length / 3);
    // No password as it is: the network between the Pods isn't encrypted.
    expect(script.match(/getenv password \w+/g)?.every((line) => / SET_/.test(line))).toBe(true);
    expect(script.match(/^BEGIN;$/gm)).toHaveLength(1);
    expect(script).toContain("DO $$ BEGIN");
  });
});
