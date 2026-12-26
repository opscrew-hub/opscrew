/**
 * `opscrew destroy` of an app with a file bucket, with a real engine (feature 109): the plan is made
 * on a copy of the module without the bucket, and applied in the module's own folder. The module is
 * offline: the built-in `terraform_data`, and a file it reads. Only with OPSCREW_IT=1.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { detectEngines, selectEngine } from "@opscrew/iac-engine";
import { describe, expect, it } from "vitest";
import { managedCloudProject } from "../testing/managed-cloud";
import { bucketAtDestroy } from "./cloud-bucket-life";

const runIt = process.env.OPSCREW_IT === "1";
const detected = runIt ? await detectEngines() : [];
const MODULE = `resource "terraform_data" "app" {
  input = file("\${path.module}/data-task.sh")
}

module "beside" {
  source = "./beside"
}

output "app" {
  value = terraform_data.app.id
}
`;
const BESIDE = `resource "terraform_data" "worker" {
  input = file("\${path.module}/worker.json")
}
`;

describe.skipIf(!runIt)("109 a destroy beside a bucket, with a real engine", () => {
  for (const name of ["tofu", "terraform"] as const) {
    const found = detected.find((one) => one.name === name && one.supported);
    if (runIt && !found) console.warn(`[agents] skipping ${name}: no usable ${name} binary`);
    it.skipIf(!found)(
      `plans on the copy, applies in the module's folder and leaves the bucket (${name})`,
      async () => {
        const { deps, plan } = await managedCloudProject("aws", { deployed: false });
        const infra = join(deps.paths.root, plan.infra.dir);
        await rm(infra, { recursive: true, force: true });
        await mkdir(join(infra, "beside"), { recursive: true });
        await writeFile(join(infra, "main.tf"), MODULE);
        await writeFile(join(infra, "data-task.sh"), "echo data\n");
        await writeFile(join(infra, "beside", "main.tf"), BESIDE);
        await writeFile(join(infra, "beside", "worker.json"), "{}");
        const env = { ...process.env, ...deps.env };
        const engine = await selectEngine(name, { env, redactor: deps.redactor });
        await engine.init(infra, { env });
        const made = await engine.plan(infra, join(deps.paths.stateDir, "made.tfplan"), { env });
        const approval = { approvedPlanHash: made.planHash };
        expect((await engine.apply(infra, made.planFile, approval, { env })).ok).toBe(true);

        // The bucket beside them, as its provider would have left it.
        const file = join(infra, "terraform.tfstate");
        const state = JSON.parse(await readFile(file, "utf8")) as { resources: unknown[] };
        state.resources.push({
          mode: "managed",
          type: "aws_s3_bucket",
          name: "uploads",
          provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
          instances: [{ schema_version: 0, attributes: { bucket: "the-files", id: "the-files" } }],
        });
        await writeFile(file, JSON.stringify(state));

        const bucket = await bucketAtDestroy(
          { ...deps, env },
          {
            plan,
            region: "eu-central-1",
            engine,
            infraDir: infra,
            deleteData: false,
            end: { says: () => undefined },
            connect: async () => ({ bucket: async () => ({ name: "the-files", whose: "app" }) }),
          },
        );
        try {
          const planned = await engine.plan(bucket.dir, join(deps.paths.stateDir, "gone.tfplan"), {
            destroy: true,
            env: bucket.env,
          });
          expect(
            planned.changes.map(({ address, action }) => `${action} ${address}`).sort(),
          ).toEqual(["delete module.beside.terraform_data.worker", "delete terraform_data.app"]);
          bucket.check(planned);
          await bucket.letGo();
          const done = await engine.apply(
            infra,
            planned.planFile,
            { approvedPlanHash: planned.planHash, allowDestroy: true },
            { env },
          );
          expect(done.ok ? "" : done.log).toBe("");
          expect(await engine.stateResources(file, { env })).toEqual([]);
        } finally {
          await bucket.close();
        }
        expect((await bucket.finish()).join("\n")).toContain("the-files");
      },
      120_000,
    );
  }
});
