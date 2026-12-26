// #623: `app.single`, the promise that the web process never runs twice at once.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DeclaredAppSchema, DeployPlanSchema, parseArtifact, singleWebRefusal } from "./index";
import { checkSingleWeb, type SingleWebPlanFields } from "./single-web";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = async (name: string) =>
  parseArtifact("plan", await readFile(new URL(name, FIXTURES), "utf8"), "fixture");

const Rules = z.custom<SingleWebPlanFields>().superRefine(checkSingleWeb);
const BASE: SingleWebPlanFields = {
  app: { single: true },
  target: { provider: "hetzner" },
  deploy: { strategy: "recreate" },
};
const issues = (plan: SingleWebPlanFields) =>
  Rules.safeParse(plan).error?.issues.map((i) => `${i.path.join(".")} ${i.message}`) ?? [];

describe("app.single in a plan (#623)", () => {
  it("is kept with a recreate deploy, and absent stays absent", async () => {
    const plan = await fixture("plan.yaml");
    expect("single" in plan.app).toBe(false);
    const single = { ...plan, app: { ...plan.app, single: true } };
    const parsed = DeployPlanSchema.parse({
      ...single,
      deploy: { ...plan.deploy, strategy: "recreate" },
    });
    expect(parsed.app.single).toBe(true);
    expect(
      DeployPlanSchema.safeParse({ ...single, deploy: { ...plan.deploy, strategy: "rolling" } })
        .error?.issues[0]?.path,
    ).toEqual(["deploy", "strategy"]);
    expect(
      DeployPlanSchema.safeParse({ ...plan, app: { ...plan.app, single: false } }).success,
    ).toBe(false);
  });

  it("is refused for an app without a web process", async () => {
    const plan = await fixture("plan-no-web.yaml");
    const result = DeployPlanSchema.safeParse({ ...plan, app: { ...plan.app, single: true } });
    expect(result.error?.issues.map((i) => i.message)).toEqual([
      expect.stringContaining("its container never runs twice anyway"),
    ]);
  });

  it("refuses whatever runs a second web process beside the first, naming both ways out", () => {
    expect(issues(BASE)).toEqual([]);
    expect(issues({ ...BASE, deploy: { strategy: "rolling" } })).toEqual([
      expect.stringMatching(/^deploy\.strategy must be "recreate" when app\.single is set/),
    ]);
    expect(issues({ ...BASE, app: { single: true, servers: ["web-2"] } })).toEqual([
      expect.stringMatching(
        /^app\.servers is refused .*remove app\.servers, or remove app\.single$/,
      ),
    ]);
    expect(
      issues({
        ...BASE,
        scaling: { loadBalancer: { kind: "edge" }, canary: { enabled: true }, autoscale: {} },
      }),
    ).toEqual([
      expect.stringMatching(/^scaling\.loadBalancer is refused/),
      expect.stringMatching(/^scaling\.canary is refused .*beside the current one/),
      expect.stringMatching(/^scaling\.autoscale is refused/),
    ]);
  });

  it("allows what never starts a second web process", () => {
    expect(
      issues({
        ...BASE,
        scaling: {
          canary: { enabled: false },
          crashLoopRollback: {},
          workerAutoscale: {},
        } as never,
      }),
    ).toEqual([]);
    for (const provider of ["own", "portainer", "localhost", "vultr"]) {
      expect(issues({ ...BASE, target: { provider } })).toEqual([]);
    }
  });

  it.each([
    ["aws", "ecs-fargate", "Amazon ECS", "ec2-compose"],
    ["aws", "ecs-ec2", "Amazon ECS", "ec2-compose"],
    ["aws", "lambda-web", "AWS Lambda", "ec2-compose"],
    ["aws", "lambda-event", "AWS Lambda", "ec2-compose"],
    ["aws", "lightsail-containers", "Amazon Lightsail", "ec2-compose"],
    ["azure", "container-apps", "Azure Container Apps", "vm-compose"],
    ["azure", "app-service", "Azure App Service", "vm-compose"],
    ["gcp", "cloud-run", "Cloud Run", "compute-engine"],
  ])("refuses %s's %s and names its server", (provider, compute, place, server) => {
    expect(issues({ ...BASE, target: { provider, compute } })).toEqual([
      expect.stringMatching(
        new RegExp(`^app\\.single is refused on ${place}: .*--set compute=${server}.*remove app`),
      ),
    ]);
    expect(singleWebRefusal({ provider, compute: server })).toBeUndefined();
  });

  it("refuses any unknown or new managed compute (allowlist only: ec2-compose, vm-compose, compute-engine)", () => {
    expect(issues({ ...BASE, target: { provider: "aws", compute: "app-runner" } })).toEqual([
      expect.stringMatching(/app\.single is refused .*app-runner.*--set compute=ec2-compose/),
    ]);
    expect(issues({ ...BASE, target: { provider: "azure", compute: "functions" } })).toEqual([
      expect.stringMatching(/app\.single is refused .*functions.*--set compute=vm-compose/),
    ]);
    expect(issues({ ...BASE, target: { provider: "gcp", compute: "gke-autopilot" } })).toEqual([
      expect.stringMatching(/app\.single is refused .*gke-autopilot.*--set compute=compute-engine/),
    ]);
    expect(singleWebRefusal({ provider: "aws", compute: undefined })).toBeDefined();
    expect(singleWebRefusal({ provider: "aws", compute: "vm-compose" })).toBeDefined();
  });

  it.each(["hosting", "cloudflare-workers", "github-pages"])("refuses %s", (provider) => {
    expect(issues({ ...BASE, target: { provider } })).toEqual([
      expect.stringMatching(/^app\.single is refused with .*your own server or a Portainer/),
    ]);
  });
});

describe("app.single in declared.yaml (#623)", () => {
  const declared = (app: object) => DeclaredAppSchema.safeParse({ schemaVersion: 1, app });

  it("takes only true, beside a web process", () => {
    expect(declared({ port: 3000, single: true }).data?.app?.single).toBe(true);
    expect(declared({ single: true }).success).toBe(true);
    expect(declared({ single: false }).success).toBe(false);
    const noWeb = declared({ healthCheck: { kind: "process" }, single: true });
    expect(noWeb.error?.issues[0]?.path).toEqual(["app", "single"]);
  });
});
