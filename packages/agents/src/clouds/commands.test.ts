/** Each command on a cloud's app runs that cloud's code, and no other cloud's (feature 119). */
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAdvise } from "../advise";
import { cloudAppAt } from "../app-control/cloud";
import { runDrift } from "../drift";
import { readLogs } from "../logs";
import { rotateCloudAppSecrets } from "../rotate/cloud";
import { cloudStore } from "../rotate/cloud-database";
import { listSnapshots, takeSnapshot } from "../snapshot";
import { databaseAt } from "../snapshot/cloud";
import { cloudStatusReport } from "../status/cloud";
import {
  MANAGED_CLOUDS,
  type ManagedCloudProject,
  managedCloudProject,
  withAppSecret,
  writeManagedState,
} from "../testing";
import { runVerify } from "../verify";
import { cloudOf } from "./index";

/** The clouds' functions that ran, in order, as `<cloud>.<function>`. */
const ran = vi.hoisted(() => [] as string[]);
/** The functions `names` of a cloud's module, which note that they ran. */
const noting = vi.hoisted(
  () =>
    <T extends object>(cloud: string, real: T): T =>
      Object.fromEntries(
        Object.entries(real).map(([name, value]) => [
          name,
          typeof value === "function"
            ? (...args: unknown[]) => {
                ran.push(`${cloud}.${name}`);
                return value(...args);
              }
            : value,
        ]),
      ) as T,
);
vi.mock("../aws/operations", async (real) => noting("aws", await real<object>()));
vi.mock("../azure/operations", async (real) => noting("azure", await real<object>()));
vi.mock("../gcp/operations", async (real) => noting("gcp", await real<object>()));
vi.mock("../aws/design", async (real) => noting("aws", await real<object>()));
vi.mock("../azure/design", async (real) => noting("azure", await real<object>()));
vi.mock("../gcp/design", async (real) => noting("gcp", await real<object>()));
vi.mock("../aws/provision", async (real) => noting("aws", await real<object>()));
vi.mock("../azure/provision", async (real) => noting("azure", await real<object>()));
vi.mock("../gcp/provision", async (real) => noting("gcp", await real<object>()));

/** A cloud's name in its functions' names. */
const NAMES = { aws: "Aws", azure: "Azure", gcp: "Gcp" } as const;

/** What the infrastructure puts out that a command needs first. */
const outputs = {
  log_analytics_workspace_id: "workspace-1",
  key_vault_uri: "https://kv-shop.vault.azure.net/",
};

const COMMANDS: Record<
  string,
  {
    /** The cloud's function for it, with `Cloud` for the cloud's name. */
    readonly runs: string;
    readonly run: (project: ManagedCloudProject, id: ManagedCloudProviderId) => Promise<unknown>;
  }
> = {
  advise: { runs: "runCloudAdvise", run: ({ deps, plan }) => runAdvise(deps, plan) },
  drift: { runs: "runCloudDrift", run: ({ deps, services }) => runDrift(deps, { services }) },
  logs: {
    runs: "runCloudLogs",
    run: ({ deps, plan, services }) => readLogs(deps, plan, { services }),
  },
  "start and stop": {
    runs: "cloudApp",
    run: ({ deps, plan, engine }) => cloudAppAt(deps, plan, engine),
  },
  status: {
    runs: "runCloudStatus",
    run: ({ deps, plan, engine }) => cloudStatusReport(deps, plan, engine),
  },
  verify: { runs: "runCloudVerify", run: ({ deps }) => runVerify(deps) },
  "rotate app": {
    runs: "runCloudRotateSecrets",
    run: ({ deps, plan, engine }) =>
      rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine }),
  },
  "rotate database": {
    runs: "cloudValueStore",
    run: ({ deps, plan, engine }) => cloudStore(deps, plan, engine),
  },
  "snapshot list": {
    runs: "runCloudSnapshotList",
    run: ({ deps, services }) => listSnapshots(deps, { services }),
  },
  snapshot: {
    runs: "runCloudSnapshotTake",
    run: ({ deps, services }) => takeSnapshot(deps, { services }),
  },
  "the database's place": {
    runs: "cloudDatabase",
    run: ({ deps, plan, engine }) => databaseAt(deps, plan, engine),
  },
  design: {
    runs: "runCloudDesign",
    run: ({ deps }, id) => cloudOf(id).design(deps, { optionId: `${id}-balanced`, preview: true }),
  },
  provision: {
    runs: "runCloudProvision",
    run: ({ deps, plan, engine }, id) =>
      cloudOf(id).provision(deps, {
        plan,
        engine,
        githubRepo: "acme/shop",
        githubSubjectRepo: undefined,
        planOnly: true,
      }),
  },
  destroy: {
    runs: "runCloudDestroy",
    run: async ({ deps, plan, engine }, id) => {
      // Nothing is left: a state with resources that the engine doesn't show stops a destroy.
      await writeManagedState(deps, plan, { resources: [] });
      await cloudOf(id).destroy(deps, { plan, engine });
    },
  },
};

beforeEach(() => {
  ran.length = 0;
});

describe.each(MANAGED_CLOUDS)("on %s", (id) => {
  const named = (runs: string) => `${id}.${runs.replace("Cloud", NAMES[id]).replace(/^cloud/, id)}`;

  it.each(Object.entries(COMMANDS))("%s runs that cloud's code only", async (_, { runs, run }) => {
    const project = await managedCloudProject(id, {
      outputs,
      env: { APP_SECRET: fakeSecret("stripe-live-key", id) },
      edit: withAppSecret,
    });
    project.deps.fetch = async () => new Response("ok");
    ran.length = 0;
    await run(project, id);
    expect(ran).toContain(named(runs));
    expect(ran.filter((one) => !one.startsWith(`${id}.`))).toEqual([]);
  });

  it("verify skips the app's address where Cloudflare Access's login page answers (#756)", async () => {
    const domain = "shop.example.com";
    const { deps } = await managedCloudProject(id, {
      outputs,
      edit: (plan) => ({ ...plan, dns: { ...plan.dns, domain } }),
    });
    const location = `https://acme.cloudflareaccess.com/cdn-cgi/access/login/${domain}`;
    deps.fetch = async () => new Response(null, { status: 302, headers: { location } });
    const { checks } = await runVerify(deps);
    expect(checks.find((check) => check.id === `${id}-https-endpoint`)).toMatchObject({
      status: "skip",
      message: expect.stringContaining("the app itself couldn't be asked from outside"),
    });
  });
});
