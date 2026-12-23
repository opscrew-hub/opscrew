/**
 * What OpsCrew doesn't do for an app on AWS, Azure or Google Cloud (issue #531, review of #539):
 * each command stops before it reads or changes anything, never says that a deployed app isn't
 * deployed, and names what to do instead. On an EC2 server of AWS too.
 */
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveProjectPaths } from "@opscrew/core";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { addonDisable, addonEnable, addonOpen, addonStatus } from "./addons";
import { controlApp } from "./app-control";
import { listApps } from "./apps";
import { removeApp } from "./apps/remove";
import { prepareMove } from "./cloudflare-move/prepare";
import { unlockData } from "./crypt";
import { runDns } from "./dns";
import { nextProjectStep } from "./domain/project";
import { runDrift } from "./drift";
import { removeEnvironment, setEnvironment } from "./environments";
import { addEnvironment } from "./environments/add";
import { withDeploySource } from "./environments/source";
import {
  describePortainerStatus,
  portainerDisable,
  portainerEnable,
  portainerStatus,
} from "./portainer";
import { promote } from "./promote";
import { retirePostgresSource } from "./provision/postgres-rebuild-retire";
import { promoteReplica, rebuildReplica } from "./replica";
import { refuseCloudRotation } from "./rotate/cloud";
import { recoveryStatus, recoveryStatusLines } from "./secrets/copy";
import { recordServerAddress } from "./shared";
import { componentStatusReport } from "./status";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  type ManagedCloudProject,
  managedCloudProject,
  type ScriptedApprovalHandler,
  ScriptedRunner,
  type TestPhaseDeps,
  withAppSecret,
  writeManagedState,
} from "./testing";
import { checkValueChange } from "./values";

const asks = (deps: TestPhaseDeps) => (deps.approvalHandler as ScriptedApprovalHandler).requests;

/** An app with its containers on an EC2 server of AWS, provisioned from this computer. */
async function ec2Project(edit?: (plan: DeployPlan) => DeployPlan): Promise<ManagedCloudProject> {
  const project = await managedCloudProject("aws", {
    setFlags: ["compute.service=ec2-compose"],
    deployed: false,
    ...(edit === undefined ? {} : { edit }),
  });
  await writeManagedState(project.deps, project.plan);
  await recordServerAddress(project.deps.paths, { ipv4: "203.0.113.10" });
  return project;
}

/** Each place an app runs on a cloud, with the cloud's name. */
const PLACES = [
  ...MANAGED_CLOUDS.map((id) => ({
    place: id as string,
    name: CLOUD_FACTS[id].name as string,
    make: () => managedCloudProject(id, { edit: withAppSecret }),
  })),
  { place: "an EC2 server", name: "AWS", make: () => ec2Project(withAppSecret) },
];

describe.each(PLACES)("commands OpsCrew doesn't have on $place", ({ place, name, make }) => {
  const ec2 = place === "an EC2 server";

  it("stop before anything is read or changed, and say what to do instead", async () => {
    const { deps, plan, cloud } = await make();
    const asked = asks(deps).length;
    const runs: [string, () => Promise<unknown>, RegExp][] = [
      ["dns", () => runDns(deps), /dns\.domain.*`opscrew provision`/],
      ["portainer enable", () => portainerEnable(deps, {}), /`opscrew status`/],
      ["portainer disable", () => portainerDisable(deps, {}), /`opscrew status`/],
      [
        "values set",
        () => checkValueChange(deps, plan, { set: ["APP_SECRET"], unset: [] }),
        ec2 ? /\.env.*`opscrew provision`/ : /`opscrew rotate app:<NAME>`/,
      ],
      [
        "values unset",
        () => checkValueChange(deps, plan, { set: [], unset: ["APP_SECRET"] }),
        /`opscrew provision`/,
      ],
      ["promote", () => promote(deps, { target: "prod" }), /main.*deploy/],
      ["db promote", () => promoteReplica(deps), /database/],
      ["db replica rebuild", () => rebuildReplica(deps), /database/],
      ["db retire-source", () => retirePostgresSource(deps), /database/],
      ["unlock", () => unlockData(deps), /encrypt/],
      ["addon enable", () => addonEnable(deps, plan, "beszel"), /`opscrew logs`/],
      ["addon disable", () => addonDisable(deps, plan, "beszel"), /`opscrew logs`/],
      ["addon open", () => addonOpen(deps, plan, "beszel"), /`opscrew logs`/],
    ];
    for (const [command, run, instead] of runs) {
      await expect(run(), command).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(new RegExp(`on ${name}\\. Nothing was changed\\.$`)),
        hint: expect.stringMatching(instead),
      });
    }
    await expect(controlApp(deps, { verb: "stop" })).rejects.toThrow(/nothing was changed/i);
    await expect(setEnvironment(deps, { from: "staging" })).rejects.toThrow(
      new RegExp(`on ${name}\\. Nothing was changed\\.`),
    );
    expect(cloud.calls).toEqual([]);
    expect(asks(deps)).toHaveLength(asked);
  });

  it("rotate names what it does rotate there for every other name", async () => {
    const { plan } = await make();
    for (const kind of ["deploy-key", "check-key", "network", "portainer", "monitoring"]) {
      expect(() => refuseCloudRotation(plan, kind, [kind], ""), kind).toThrow(
        new RegExp(`can't rotate ${kind} on ${name}\\. Nothing was changed\\.`),
      );
    }
    for (const kind of ["services", "token", "recovery-key"]) {
      expect(() => refuseCloudRotation(plan, kind, [kind], ""), kind).not.toThrow();
    }
  });

  it("portainer status, addon status and domain never suggest a command that can't work", async () => {
    const { deps, plan } = await make();
    const portainer = describePortainerStatus(await portainerStatus(deps));
    expect(portainer).toContain(name);
    await addonStatus(deps, plan);
    const step = nextProjectStep(deps, { plan } as never, {
      domain: "example.com",
      hostname: "app.example.com",
      stays: "stays on Cloudflare DNS",
    });
    const kept = nextProjectStep(deps, { plan } as never, {
      domain: "example.com",
      hostname: "app.example.com",
      keptDomain: "old.example.com",
      stays: "stays on Cloudflare DNS",
    });
    const said = [portainer, deps.reporter.text(), step, kept].join("\n");
    expect(said).not.toMatch(/opscrew (portainer enable|addon enable|dns)/);
    expect(`${step}${kept}`.match(/opscrew provision/g)?.length).toBeGreaterThanOrEqual(2);
    expect(kept).toContain("dns.domain");
  });

  it("secrets status says that the infrastructure's state is not in the recovery copy", async () => {
    const { deps, plan } = await make();
    const lines = recoveryStatusLines(await recoveryStatus(deps)).join("\n");
    expect(lines).toContain(`${plan.infra.dir}/terraform.tfstate`);
    expect(lines).toContain("not in the recovery copy");
  });

  it("cloudflare move stops before it asks for a token", async () => {
    const { deps, plan } = await make();
    await writeArtifact("plan", deps.paths.files.plan, onCloudflare(plan));
    await expect(prepareMove(deps, { to: "another" })).rejects.toMatchObject({
      message: expect.stringMatching(new RegExp(`on ${name}\\. Nothing was changed\\.$`)),
      hint: expect.stringContaining("Cloudflare dashboard"),
    });
  });
});

describe("what works on an EC2 server of AWS and nowhere else at a cloud", () => {
  it("rotates CloudFront's token, only where CloudFront is in front of the server", async () => {
    const { plan } = await ec2Project();
    const kind = "edge-origin-token";
    expect(() => refuseCloudRotation(plan, kind, [kind], "")).toThrow(/Nothing was changed/);
    if (plan.target.provider !== "aws") throw new Error("the plan is on AWS");
    const edge = {
      service: "cloudfront-acm",
      why: "in front of the server",
      alternatives: [],
      monthlyCostUsd: 0,
      config: {},
    };
    const components = { ...plan.target.components, edge };
    const fronted: DeployPlan = { ...plan, target: { ...plan.target, components } };
    expect(() => refuseCloudRotation(fronted, kind, [kind], "")).not.toThrow();
  });
});

describe("another environment deployed with a cloud environment's releases", () => {
  it("is refused before the plan changes", async () => {
    const prod = await managedCloudProject("aws");
    const { root } = prod.deps.paths;
    await managedCloudProject("gcp", { root, environment: "staging" });
    const own = await readArtifact("plan", prod.deps.paths.files.plan);
    await expect(withDeploySource(prod.deps.paths, own, "staging")).rejects.toThrow(
      "OpsCrew can't deploy prod with staging's releases: staging runs on Google Cloud. Nothing was changed.",
    );
  });

  it.each(MANAGED_CLOUDS)(
    "is refused when it is added on %s, unless it has a branch",
    async (id) => {
      const { deps } = await managedCloudProject(id);
      const branches = `${"a".repeat(40)}\trefs/heads/develop\n`;
      const staging = {
        ...deps,
        runner: new ScriptedRunner((_command, args) => ({
          exitCode: 0,
          stdout: args.includes("ls-remote") ? branches : "",
          stderr: "",
        })),
        paths: resolveProjectPaths(deps.paths.root, { env: {}, environment: "staging" }),
      };
      await expect(addEnvironment(staging, { answers: { from: "prod" } })).rejects.toThrow(
        "OpsCrew can't deploy staging with prod's releases",
      );
      await addEnvironment(staging, { answers: { from: "main", branch: "develop" } });
      expect(await readArtifact("plan", staging.paths.files.plan)).toMatchObject({
        environment: { name: "staging", deploySource: { from: "main" } },
        cicd: { branch: "develop" },
        target: { provider: id },
      });
    },
  );
});

function onCloudflare(plan: DeployPlan): DeployPlan {
  return { ...plan, dns: { ...plan.dns, provider: "cloudflare", domain: "app.example.com" } };
}

describe.each(MANAGED_CLOUDS)("drift without a state on this computer, on %s", (id) => {
  it("says so as status does, never that nothing is deployed", async () => {
    const { deps, services } = await managedCloudProject(id, { deployed: false });
    await expect(runDrift(deps, { services })).rejects.toMatchObject({
      message: expect.stringContaining(
        `This computer holds no state of prod's resources on ${CLOUD_FACTS[id].name}`,
      ),
      hint: expect.stringContaining("on the computer that provisioned them"),
    });
  });
});

describe.each(MANAGED_CLOUDS)("env remove and app remove on %s", (id) => {
  const second = async (of: { app?: string; environment?: string }) => {
    const prod = await managedCloudProject(id);
    return managedCloudProject(id, { ...of, root: prod.deps.paths.root });
  };

  it("keep an environment that is live there, and its state", async () => {
    const staging = await second({ environment: "staging" });
    await expect(removeEnvironment(staging.deps)).rejects.toMatchObject({
      message: expect.stringContaining("The staging environment is deployed"),
      hint: expect.stringContaining("opscrew destroy --env staging"),
    });
    const app = await second({ app: "worker" });
    const record = join(app.deps.paths.artefactsDir, "app.yaml");
    await writeArtifact("app", record, { schemaVersion: 1, dir: "worker" });
    await expect(removeApp(app.deps)).rejects.toThrow(/The app worker is deployed/);
    expect((await listApps(app.deps.paths)).map((one) => one.deployed)).toEqual([true, true]);
  });

  it("stop when this computer can't tell, and remove one that was destroyed", async () => {
    const { deps, plan } = await second({ environment: "staging" });
    const state = join(deps.paths.root, plan.infra.dir, "terraform.tfstate");
    await rm(state);
    await expect(removeEnvironment(deps)).rejects.toMatchObject({
      message: expect.stringContaining("This computer holds no state of staging's resources"),
      hint: expect.stringContaining(plan.infra.dir),
    });
    await writeFile(state, '{"version":4,"resources":[]}\n');
    expect(await removeEnvironment(deps)).toContain(plan.infra.dir);
  });
});

describe("opscrew status on an EC2 server of AWS", () => {
  it("reads the server's containers once the server was provisioned", async () => {
    const { deps, plan, services } = await ec2Project();
    const hosts: string[] = [];
    const report = await componentStatusReport(deps, plan, {
      services: {
        ...services,
        remote: (host) => {
          hosts.push(host);
          return {
            host,
            run: async () => ({ exitCode: 255, stdout: "", stderr: "no route", durationMs: 1 }),
          } as never;
        },
      },
    });
    expect(hosts).toContain("203.0.113.10");
    expect(report.lines.join("\n")).toContain("could not read");
  });

  it("reads no server before the first provision", async () => {
    const { deps, plan, services } = await managedCloudProject("aws", {
      setFlags: ["compute.service=ec2-compose"],
      deployed: false,
    });
    await componentStatusReport(deps, plan, {
      services: {
        ...services,
        remote: () => {
          throw new Error("no server to reach");
        },
      },
    });
  });
});
