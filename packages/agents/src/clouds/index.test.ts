import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type DeployPlan,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AWS_CLOUD } from "../aws/cloud";
import { singleWebRecreateNote } from "../design/strategy";
import { createTestPhaseDeps, MANAGED_CLOUDS, testPlan } from "../testing";
import { cloudFacts } from "./facts";
import { type Cloud, type CloudTarget, cloudOf, cloudOfPlan } from "./index";

/** A target as the rules read it: its compute and that one's settings. */
const target = (compute: string, config: object = {}) =>
  ({ compute, components: { compute: { service: compute, config } } }) as unknown as CloudTarget;

describe("the table of clouds", () => {
  it("has each cloud's own words", () => {
    const words = ({ account, console, logsConsole, databaseConsole }: Cloud) => [
      account,
      console,
      logsConsole,
      databaseConsole,
    ];
    expect(Object.fromEntries(MANAGED_CLOUDS.map((id) => [id, words(cloudOf(id))]))).toEqual({
      aws: [
        "AWS account",
        "the AWS console",
        "CloudWatch Logs in the AWS console",
        "the RDS console on AWS (Snapshots)",
      ],
      azure: [
        "Azure subscription",
        "the Azure portal",
        "the Log Analytics workspace in the Azure portal",
        "the Azure portal (the database's Backup and restore page)",
      ],
      gcp: [
        "Google Cloud project",
        "the Google Cloud console",
        "Logs Explorer in the Google Cloud console",
        "the Google Cloud console (Cloud SQL, the instance's Backups page)",
      ],
    });
  });

  it("answers for a managed cloud's plan only", () => {
    const at = (provider: string) =>
      cloudOfPlan({ target: { provider } } as unknown as Pick<DeployPlan, "target">);
    for (const id of MANAGED_CLOUDS) {
      expect(at(id)).toBe(cloudOf(id));
      expect(at(id)).toMatchObject(cloudFacts(id));
    }
    expect(() => at("hetzner")).toThrow("hetzner isn't a managed cloud");
  });

  it("doesn't compile with a member that is missing or unknown, or without a cloud", () => {
    const { account: _account, ...rest } = AWS_CLOUD;
    // @ts-expect-error: `account` is missing.
    const missing: Cloud = rest;
    // @ts-expect-error: a cloud has no `nickname`.
    const unknown: Cloud = { ...AWS_CLOUD, nickname: "the cloud" };
    // @ts-expect-error: Google Cloud is missing.
    const clouds: Parameters<typeof cloudOf>[0] extends infer Id extends string
      ? Record<Id, Cloud>
      : never = { aws: AWS_CLOUD, azure: AWS_CLOUD };
    expect([missing, unknown, clouds]).toHaveLength(3);
  });
});

describe("a cloud's rules", () => {
  it("stops spare copies at AWS only when the plan lets it", () => {
    const stops = (id: (typeof MANAGED_CLOUDS)[number], config: object) =>
      cloudOf(id).stopsSpareCopies({ ...config });
    expect(stops("aws", {})).toBe(false);
    expect(stops("aws", { allowScaleInRemoval: false })).toBe(false);
    expect(stops("aws", { allowScaleInRemoval: true })).toBe(true);
    for (const id of ["azure", "gcp"] as const) {
      expect(stops(id, { allowScaleInRemoval: false })).toBe(true);
    }
  });

  it("gives back as many copies as the plan has where the cloud counts them", () => {
    const { webCopies } = cloudOf("aws");
    expect(webCopies(target("ecs-fargate", { desiredCount: 3, minCopies: 2 }))).toBe(3);
    expect(webCopies(target("ecs-fargate", { minCopies: 2 }))).toBe(2);
    expect(webCopies(target("ecs-fargate"))).toBe(1);
    expect(webCopies(target("ecs-ec2"))).toBe(2);
    for (const id of ["azure", "gcp"] as const) {
      expect(cloudOf(id).webCopies(target("cloud-run", { desiredCount: 3 }))).toBe(1);
    }
  });

  it("shows one part's log lines only for the server that is asked itself", () => {
    expect(cloudOf("azure").logsByPart(target("vm-compose"))).toBe(true);
    expect(cloudOf("azure").logsByPart(target("container-apps"))).toBe(false);
    expect(cloudOf("gcp").logsByPart(target("compute-engine"))).toBe(false);
    expect(cloudOf("aws").logsByPart(target("ec2-compose"))).toBe(false);
  });

  it("differs in what a design keeps, and in what an apply starts", () => {
    const about = (id: (typeof MANAGED_CLOUDS)[number]) => {
      const cloud = cloudFacts(id);
      return [cloud.keepsUnusedCache, cloud.keepsOwnSizes, cloud.applyStartsStopped];
    };
    expect(about("aws")).toEqual([false, false, true]);
    expect(about("azure")).toEqual([true, true, false]);
    expect(about("gcp")).toEqual([true, false, true]);
  });

  it("has OpsCrew's probe rule at AWS alone, once CloudFront is in front", () => {
    const behind = (service?: string) =>
      ({
        components: service === undefined ? {} : { edge: { service } },
      }) as unknown as CloudTarget;
    expect(cloudFacts("aws").probeRule(behind(AWS_CLOUDFRONT_EDGE_SERVICE))).toBe(true);
    expect(cloudFacts("aws").probeRule(behind("alb"))).toBe(false);
    expect(cloudFacts("aws").probeRule(behind())).toBe(false);
    expect(cloudFacts("azure").probeRule(behind("front-door"))).toBeUndefined();
    expect(cloudFacts("gcp").probeRule(behind("cloud-cdn"))).toBeUndefined();
  });

  it("knows the servers where an app that never runs twice needs a stop grace and gets a pause", () => {
    const servers = ["vm-compose", "compute-engine", "ec2-compose", "cloud-run"];
    const grace = (id: (typeof MANAGED_CLOUDS)[number]) =>
      servers.filter((compute) => cloudFacts(id).singleStopGrace(target(compute)));
    expect(grace("aws")).toEqual([]);
    expect(grace("azure")).toEqual(["vm-compose"]);
    expect(grace("gcp")).toEqual(["compute-engine"]);
    const paused = "Requests wait meanwhile, so visitors see a short pause, not an error.";
    for (const provider of ["aws", "azure", "hetzner"]) {
      expect(singleWebRecreateNote({ provider })).toContain(paused);
    }
    expect(singleWebRecreateNote({ provider: "gcp" })).toBe(
      "Each deploy stops the old version before the new one starts, because the app's web process must never run twice (app.single). Visitors get an error for that moment.",
    );
  });

  it("reads the account from the plan at Google Cloud alone", () => {
    const planned = (provider: string, projectId: string) =>
      cloudFacts(provider as "aws").plannedAccount({
        provider,
        pins: { projectId },
      } as unknown as CloudTarget);
    expect(planned("gcp", "shop-project")).toBe("shop-project");
    expect(planned("gcp", "")).toBeUndefined();
    expect(planned("aws", "shop-project")).toBeUndefined();
    expect(planned("azure", "shop-project")).toBeUndefined();
  });

  it("gives an app's bucket to Google's own client first, and what each client needs of it", () => {
    const own = {
      client: "@google-cloud/storage",
      presignedUploads: false,
      signsLinks: true,
      variables: ["BUCKET"],
    };
    const facts = { googleStorage: own } as unknown as ProjectFacts;
    const client = (id: (typeof MANAGED_CLOUDS)[number], keyed: boolean, of = facts) =>
      cloudFacts(id).bucketClient(of, keyed);
    expect(client("gcp", false)).toEqual({ own, allows: { signsLinks: true, s3Key: false } });
    const s3 = { own: undefined, allows: { signsLinks: false, s3Key: true } };
    expect(client("gcp", true)).toEqual(s3);
    expect(client("gcp", false, {} as ProjectFacts)).toEqual(s3);
    expect(client("aws", false)).toEqual({});
    expect(client("azure", false)).toEqual({});
  });

  it("offers a new bucket in the interview at AWS and Google Cloud, and not at Azure", () => {
    expect(MANAGED_CLOUDS.map((id) => cloudFacts(id).bucketSignInText)).toEqual([
      ", which the app signs in to as itself, so there is no key",
      undefined,
      ", with a key for this bucket alone, which OpsCrew writes to Secret Manager",
    ]);
  });

  it("knows how each cloud keeps a database's snapshots", () => {
    const about = (id: (typeof MANAGED_CLOUDS)[number]) => {
      const cloud = cloudFacts(id);
      return [
        cloud.expiresSnapshots,
        cloud.restoresToATime,
        cloud.namesSnapshots,
        cloud.takesNone("B_Standard_B1ms"),
        cloud.takesNone("GP_Standard_D2s"),
        cloud.closesCopies,
      ];
    };
    expect(about("aws")).toEqual([false, false, true, false, false, true]);
    expect(about("azure")).toEqual([true, true, true, true, false, false]);
    expect(about("gcp")).toEqual([false, false, false, false, false, false]);
  });

  it("reads from AWS's guardrails alone whether the daily backups are on", () => {
    const at = (provider: string, automatedBackups: boolean) =>
      cloudFacts(provider as "aws").dailyBackups({
        provider,
        guardrails: { automatedBackups },
      } as unknown as CloudTarget);
    expect(at("aws", true)).toBe(true);
    expect(at("aws", false)).toBe(false);
    expect(at("azure", false)).toBe(true);
    expect(at("gcp", false)).toBe(true);
  });

  it("says how a design on Azure gets the data task, but on Container Apps", () => {
    const hint = (id: (typeof MANAGED_CLOUDS)[number], compute?: string) =>
      cloudFacts(id).dataTaskHint(compute, " --env staging");
    for (const compute of ["app-service", "vm-compose", undefined]) {
      expect(hint("azure", compute)).toBe(
        "This design on Azure has it only when you ask, for about 22 USD a month: run `opscrew design --set network.dataSubnetCidr=10.42.14.0/27 --env staging`, then `opscrew provision --env staging`, then this command again.",
      );
    }
    expect(hint("azure", "container-apps")).toBeUndefined();
    expect(hint("aws", "ecs-fargate")).toBeUndefined();
    expect(hint("gcp", "cloud-run")).toBeUndefined();
  });

  it("stops a Google Cloud provision without a known repository before anything is read", async () => {
    const provision = cloudOf("gcp").provision(await createTestPhaseDeps(), {
      plan: testPlan(),
      engine: {} as never,
    });
    await expect(provision).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Cannot pin Google Cloud Workload Identity Federation without a known GitHub repository (owner/repo).",
      hint: "Run `opscrew analyze` in a repository with a GitHub origin remote first so WIF pins the exact repository.",
    });
  });
});
