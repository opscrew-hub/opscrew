// "Does this computer have the value the app runs with, an older one, or none?" on every road that
// gives an app its values (#580). The app always runs with another value than this computer keeps,
// so a cell that is silent either takes the app's value over or can't know better.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { valueFingerprint } from "@opscrew/connector-portainer";
import { isForbidden, OpsCrewError } from "@opscrew/core";
import { GIT_PLATFORMS } from "@opscrew/git-platforms";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { hostingTestPlan } from "../hosting/__fixtures__/account";
import { requireAccountValues } from "../hosting/common";
import { requireSiteValues } from "../serverless/shared";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createTestPhaseDeps,
  FakeGitHub,
  ownPlan,
  portainerPlan,
  ScriptedApprovalHandler,
  sitePlan,
} from "../testing";
import { appValuesFile } from "../values/record";
import type { GitHubSetup } from "./credentials";
import {
  appSetUp,
  onlyPlans,
  requireKnownValues,
  requireNewestValues,
  type Seen,
  valueState,
} from "./known-values";
import { valuesOfRunningStack } from "./own-swarm";
import { requireStackValues } from "./portainer-flow";

const NAME = "SESSION_SECRET";
const DB = "the password of db";
const [MINE, RUNNING] = ["this-computers-value", "the-running-value"];
const VALUE_KEY = new Uint8Array(32).fill(7);
const again = "opscrew provision";

/** `plan` with the app's own secret as its only variable. */
const withSecret = (plan: DeployPlan) =>
  DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, env: [{ name: NAME, secret: true, source: "generated" }] },
  });

interface Road {
  plan: DeployPlan;
  /** The deploy secrets that hold the app's values, on the roads where a Git host does. */
  secrets?: readonly string[];
  look: (deps: PhaseDeps, plan: DeployPlan) => Promise<unknown>;
}

/** GitHub with `names` stored there. */
async function githubWith(names: readonly string[]): Promise<GitHubSetup> {
  const api = new FakeGitHub();
  for (const name of names) await api.setActionsSecret("acme", "shop", name, RUNNING);
  return { api, owner: "acme", repo: "shop", defaultBranch: "main" } as unknown as GitHubSetup;
}

const SERVER = ["OPSCREW_APP_ENV", "OPSCREW_SERVICE_DB_ENV"];
const SITE = [`OPSCREW_ENV_${NAME}`];

/** Each target kind, its app without a service or with the database `db`. */
function roads(postgres: boolean): Record<string, Road> {
  const own = ownPlan({ domain: null, postgres, deployed: true });
  const server = withSecret(own);
  const site = sitePlan({ render: "ssr" });
  const account = hostingTestPlan({ database: false });
  return {
    "a server, GitHub": {
      plan: server,
      secrets: SERVER,
      look: async (deps, plan) =>
        requireNewestValues(deps, plan, await githubWith(postgres ? SERVER : SERVER.slice(0, 1)), {
          again,
        }),
    },
    "a server, another Git host": {
      plan: server,
      secrets: SERVER,
      look: (deps, plan) =>
        requireKnownValues(deps, plan, { again, host: "Forgejo", there: () => true }),
    },
    "a site": {
      plan: withSecret({ ...site, deployment: own.deployment }),
      secrets: SITE,
      look: async (deps, plan) => requireSiteValues(deps, plan, await githubWith(SITE), { again }),
    },
    Portainer: {
      plan: withSecret(portainerPlan({ postgres, deployed: true })),
      look: (deps, plan) => {
        const running = Object.fromEntries(
          [NAME, ...(postgres ? ["OPSCREW_DB_PASSWORD"] : [])].map((name) => [
            name,
            valueFingerprint(VALUE_KEY, name, RUNNING),
          ]),
        );
        return requireStackValues(deps, plan, {
          running,
          valueKey: VALUE_KEY,
          again,
          planOnly: false,
        });
      },
    },
    "a hosting account": {
      plan: withSecret(account),
      look: (deps, plan) =>
        requireAccountValues(deps, plan, {
          files: { readFile: async () => `${NAME}=${RUNNING}\n` },
          folder: "opscrew/notes-prod",
          command: again,
          planOnly: false,
        }),
    },
    "the user's own Swarm": {
      plan: withSecret(DeployPlanSchema.parse({ ...own, target: { ...own.target, swarm: true } })),
      look: (deps, plan) =>
        valuesOfRunningStack(deps, plan, {
          running: new Map([
            [NAME, RUNNING],
            ...(postgres ? ([["OPSCREW_DB_PASSWORD", RUNNING]] as const) : []),
          ]),
          services: new Map([
            ["app", new Map([[NAME, RUNNING]])],
            ...(postgres ? [["db", new Map([["POSTGRES_PASSWORD", RUNNING]])] as const] : []),
          ]),
          again,
          planOnly: false,
        }),
    },
  };
}

/** The roads whose secrets GitHub dates. */
const GITHUB = ["a server, GitHub", "a site"];

type Kept = "generated_values.json" | "app_values.json" | "none";
type RecordOf = "this app's" | "another secret's" | "none";
type Outcome = "asked" | "stopped" | "silent";

/** What the road of `road` does on a computer with `kept` and `record`, and what it says. */
async function run(road: Road, kept: Kept, record: RecordOf, interactive: boolean, db = false) {
  const handler = new ScriptedApprovalHandler(() => false);
  const deps = await createTestPhaseDeps({ interactive, approvalHandler: handler });
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  if (kept === "generated_values.json") {
    const values = { env: { [NAME]: MINE }, ...(db ? { dbPassword: MINE } : {}) };
    await writeFile(generatedValuesFile(deps), JSON.stringify(values));
  }
  if (kept === "app_values.json") {
    await writeFile(appValuesFile(deps), JSON.stringify({ app: { [NAME]: MINE }, build: {} }));
  }
  if (record !== "none") {
    const names = record === "this app's" ? (road.secrets ?? SERVER) : ["OPSCREW_HOST"];
    await writeFile(
      deps.paths.files.deploySecrets,
      JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_KNOWN_HOSTS", ...names] }),
    );
  }
  const error = await road.look(deps, road.plan).then(
    () => undefined,
    (e: unknown) => e,
  );
  const asked = handler.requests.map(({ title, details }) => `${title}\n${details}`);
  if (error !== undefined) expect(error).toBeInstanceOf(OpsCrewError);
  const { code, message = "", hint = "" } = (error ?? {}) as Partial<OpsCrewError>;
  const outcome: Outcome =
    error === undefined ? "silent" : code === "APPROVAL_REFUSED" ? "asked" : "stopped";
  // One question at most, by the app's name; nothing is changed, and no value is shown.
  expect(asked).toHaveLength(outcome === "asked" ? 1 : 0);
  if (outcome === "asked") expect(handler.requests[0]?.confirmPhrase).toBe(road.plan.app.name);
  if (outcome !== "silent") expect(message).toContain("Nothing was changed");
  const said = [message, hint, ...asked, deps.reporter.text()].join("\n");
  expect(said).not.toContain(MINE);
  expect(said).not.toContain(RUNNING);
  return { outcome, message, said };
}

const KEPT: Kept[] = ["generated_values.json", "app_values.json", "none"];
const RECORDS: RecordOf[] = ["this app's", "another secret's", "none"];

/** What the message says of the value: another one, maybe an older one, or none here. */
const SAYS = {
  other: `other values of ${NAME}`,
  older: `its own of ${NAME} may be older ones`,
  lost: `doesn't have the values OpsCrew generated for it (${NAME})`,
};
type Says = keyof typeof SAYS | "silent";

/** By road, then by what this computer keeps and which record it has. */
const EXPECTED: Record<string, (kept: Kept, record: RecordOf) => Says> = {
  // The record says that this computer stored the app's values: they are the app's, or a date says so.
  "a server, GitHub": (kept, record) =>
    kept === "none" ? "lost" : record === "this app's" ? "silent" : "older",
  "a server, another Git host": (kept, record) =>
    kept === "none" ? "lost" : record === "this app's" ? "silent" : "older",
  "a site": (kept, record) =>
    kept === "none" ? "lost" : record === "this app's" ? "silent" : "older",
  // Compared, so no record counts.
  Portainer: (kept) => (kept === "none" ? "lost" : "other"),
  "a hosting account": (kept) => (kept === "none" ? "lost" : "other"),
  // A value this computer didn't generate is taken over from the stack.
  "the user's own Swarm": (kept) => (kept === "generated_values.json" ? "other" : "silent"),
};

function expected(road: string, kept: Kept, record: RecordOf): Says {
  const says = EXPECTED[road];
  if (says === undefined) throw new Error(`Say in EXPECTED what the road of ${road} does.`);
  return says(kept, record);
}

/** GitHub's date of a secret this computer keeps none of: said, since it can't be compared. */
const UNTOLD = "OpsCrew can't tell whether another computer changed";

describe("the app's own secret on every road (#580)", () => {
  const cells = Object.keys(roads(false)).flatMap((road) =>
    KEPT.flatMap((kept) => RECORDS.map((record) => ({ road, kept, record }))),
  );
  it.each(cells)("$road: kept in $kept, the record is $record", async ({ road, kept, record }) => {
    const says = expected(road, kept, record);
    const at = roads(false)[road] as Road;
    for (const interactive of [true, false]) {
      const { outcome, message, said } = await run(at, kept, record, interactive);
      expect(outcome).toBe(says === "silent" ? "silent" : interactive ? "asked" : "stopped");
      if (says !== "silent") expect(message).toContain(SAYS[says]);
      else if (GITHUB.includes(road)) expect(said).toContain(UNTOLD);
    }
  });
});

describe("an app variable named OPSCREW_… on a Swarm in Portainer (#670)", () => {
  it("is compared under the name the stack has it by", async () => {
    const name = "OPSCREW_SESSION_SECRET";
    const held = `OPSCREW_APPENV_${name}`;
    const base = portainerPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      deploy: { ...base.deploy, snapshots: false },
      snapshots: undefined,
      app: { ...base.app, env: [{ name, secret: true, source: "generated" }] },
    });
    const look = async (running: string) => {
      const deps = await createTestPhaseDeps({ interactive: false });
      await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
      await writeFile(generatedValuesFile(deps), JSON.stringify({ env: { [name]: MINE } }));
      return requireStackValues(deps, plan, {
        running: { [held]: valueFingerprint(VALUE_KEY, held, running) },
        valueKey: VALUE_KEY,
        again,
        planOnly: false,
      });
    };
    await look(MINE);
    await expect(look(RUNNING)).rejects.toThrow(`other values of ${name}`);
  });
});

describe("a database's password on every road (#580)", () => {
  const cells = Object.keys(roads(true))
    .filter((road) => road !== "a site" && road !== "a hosting account")
    .flatMap((road) =>
      (["generated_values.json", "none"] as const).flatMap((kept) =>
        RECORDS.map((record) => ({ road, kept, record })),
      ),
    );
  it.each(cells)("$road: kept in $kept, the record is $record", async ({ road, kept, record }) => {
    const says = expected(road, kept, record);
    const at = roads(true)[road] as Road;
    for (const interactive of [true, false]) {
      const { outcome, message, said } = await run(at, kept, record, interactive, true);
      // Never a new one, nor another one for sure; one that may be older is compared by the user.
      const mayAsk = says === "older" && interactive;
      expect(outcome).toBe(says === "silent" ? "silent" : mayAsk ? "asked" : "stopped");
      if (says === "silent") {
        if (GITHUB.includes(road)) expect(said).toContain(UNTOLD);
        continue;
      }
      expect(message).toContain(DB);
      expect(message).toContain(NAME);
      if (mayAsk) expect(said).toContain("Compare first");
    }
  });
});

describe("a value that only some of what this computer has covers (#580)", () => {
  it.each(["a server, GitHub", "a server, another Git host"])(
    "names the app's secret as new when only the database's password was brought (%s)",
    async (name) => {
      const road = roads(true)[name] as Road;
      const handler = new ScriptedApprovalHandler(() => false);
      const deps = await createTestPhaseDeps({ interactive: true, approvalHandler: handler });
      await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
      await writeFile(generatedValuesFile(deps), JSON.stringify({ dbPassword: RUNNING }));
      const error = await road.look(deps, road.plan).catch((e: unknown) => e as OpsCrewError);
      const [asked, ...more] = handler.requests;
      expect(more).toEqual([]);
      expect(asked?.details).toContain(`its own of ${DB} may be older ones`);
      expect(asked?.details).toContain(`It has none of ${NAME}, so the app would get a new one.`);
      expect(asked?.details).toMatch(new RegExp(`With a new ${NAME}, people are logged out`));
      // How to bring it, too.
      expect(asked?.details).toContain(`"env":{"${NAME}":"<${NAME}>"}`);
      expect((error as OpsCrewError).message).toContain("Nothing was changed");
    },
  );

  it.each(["a server, GitHub", "a server, another Git host"])(
    "goes on with a variable or a service the plan adds on the computer that set it up (%s)",
    async (name) => {
      const base = roads(false)[name] as Road;
      const [plan, kept] = [roads(true)[name]?.plan as DeployPlan, { [NAME]: MINE }];
      const added = { name: "ADDED_SECRET", secret: true, source: "generated" as const };
      const deps = await createTestPhaseDeps({ interactive: false });
      await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
      await writeFile(generatedValuesFile(deps), JSON.stringify({ env: kept }));
      await writeFile(appValuesFile(deps), JSON.stringify({ app: kept, build: {} }));
      await writeFile(
        deps.paths.files.deploySecrets,
        JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_APP_ENV"] }),
      );
      const next = { ...plan, app: { ...plan.app, env: [...plan.app.env, added] } };
      expect(await base.look(deps, next)).toEqual([]);
    },
  );

  it.each([
    ["goes on with", "never stored", ["OPSCREW_ENV_STRIPE_KEY"]],
    ["stops for", "stored, and somebody deleted on GitHub", ["OPSCREW_ENV_STRIPE_KEY", ...SITE]],
  ])("%s a site's first generated secret that this computer %s", async (goes, _when, names) => {
    const road = roads(false)["a site"] as Road;
    const stripe = { name: "STRIPE_KEY", secret: true, source: "user" as const };
    const plan = { ...road.plan, app: { ...road.plan.app, env: [stripe, ...road.plan.app.env] } };
    const deps = await createTestPhaseDeps({ interactive: false });
    await mkdir(dirname(deps.paths.files.deploySecrets), { recursive: true });
    await writeFile(deps.paths.files.deploySecrets, JSON.stringify({ repo: "acme/shop", names }));
    const github = await githubWith(["OPSCREW_ENV_STRIPE_KEY"]);
    const work = requireSiteValues(deps, plan, github, { again });
    if (goes === "stops for") await expect(work).rejects.toThrow(SAYS.lost);
    else expect(await work).toBeUndefined();
  });

  it("counts a date under the repository's earlier name, and none of another secret", async () => {
    const road = roads(false)["a server, GitHub"] as Road;
    for (const [secret, silent] of [
      ["OPSCREW_APP_ENV", true],
      ["OPSCREW_HOST", false],
    ] as const) {
      const deps = await createTestPhaseDeps({ interactive: false });
      await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
      await writeFile(generatedValuesFile(deps), JSON.stringify({ env: { [NAME]: MINE } }));
      const date = { updatedAt: "2026-10-01T10:00:00Z", sha256: "a".repeat(64) };
      await writeFile(
        `${deps.paths.projectHomeDir}/secret_dates.json`,
        JSON.stringify({ "acme/earlier-name": { [secret]: date } }),
      );
      const work = road.look(deps, road.plan);
      if (silent) expect(await work).toEqual([]);
      else await expect(work).rejects.toThrow("may be older ones");
    }
  });
});

describe("a token that may not look at the Git host's secrets (#644)", () => {
  const own = roads(false)["a server, GitHub"] as Road;

  /** The road of `platform`, whose API answers every request with `status`. */
  function refusing(
    platform: (typeof GIT_PLATFORMS)[number],
    status: number,
    plans: boolean,
    deployment: DeployPlan["deployment"] = own.plan.deployment,
  ): Road {
    const owner = platform.id === "azure-devops" ? "acme/Shop" : "acme";
    const host = platform.defaultHost;
    const remote = { host, owner, repo: "shop", fullPath: `${owner}/shop` };
    const { client } = platform.createConnector({
      token: "the-token",
      host,
      remote,
      fetch: async () => new Response(JSON.stringify({ message: "no" }), { status }),
    });
    if (client === undefined) throw new Error(`${platform.id} has no client`);
    const plan = {
      ...own.plan,
      deployment,
      cicd: { ...own.plan.cicd, provider: platform.cicdProvider },
    } as DeployPlan;
    const input = { again, ...(plans ? { planOnly: true, mayRefuse: true } : {}) };
    return {
      plan,
      secrets: SERVER,
      look: (deps) => {
        if (platform.id === "github") {
          const github = {
            api: (client as unknown as { raw: GitHubSetup["api"] }).raw,
            owner,
            repo: "shop",
          } as GitHubSetup;
          const there = () => appSetUp(plan, { github, mayRefuse: input.mayRefuse });
          return requireNewestValues(deps, plan, github, { ...input, there });
        }
        return requireKnownValues(deps, plan, {
          ...input,
          host: platform.displayName,
          there: () =>
            appSetUp(plan, { gitPlatform: { client, remote }, mayRefuse: input.mayRefuse }),
        });
      },
    };
  }

  const platforms = GIT_PLATFORMS.map((platform) => [platform.id, platform] as const);

  it.each(platforms)("%s: a plan counts the values as there, and says why", async (_, platform) => {
    const road = refusing(platform, 403, true);
    const lost = await run(road, "none", "none", true);
    expect(lost.outcome).toBe("stopped");
    expect(lost.message).toContain(SAYS.lost);
    const asked = `The token couldn't check whether ${platform.displayName} has them:`;
    expect(lost.message).toContain(asked);
    // The other way on: the app's values may never have got there.
    const way = `Plan with a token that may read them: the plan goes on if ${platform.displayName} has none. Otherwise, `;
    expect(lost.said).toContain(way);
    expect(lost.message).not.toContain("..");
    // Values here that this computer never stored may be older ones.
    const older = await run(road, "generated_values.json", "none", true);
    expect(older.outcome).toBe("stopped");
    expect(older.message).toContain(SAYS.older);
    expect(older.message).toContain(asked);
    expect(older.said).toContain(way);
  });

  it.each(platforms)("%s: a plan with every value known goes on", async (id, platform) => {
    const road = refusing(platform, 403, true);
    const { outcome, said } = await run(road, "generated_values.json", "this app's", false);
    expect(outcome).toBe("silent");
    // GitHub's dates would have told more.
    expect(said.includes("This plan can't tell whether another computer changed")).toBe(
      id === "github",
    );
  });

  /** GitHub refuses the dates; this computer stored the app's values, all but `ADDED_SECRET`. */
  async function withAdded(deployment?: DeployPlan["deployment"]) {
    const github = GIT_PLATFORMS.find(({ id }) => id === "github");
    if (github === undefined) throw new Error("There is no GitHub.");
    const road = refusing(github, 403, true, deployment);
    const added = { name: "ADDED_SECRET", secret: true, source: "generated" as const };
    road.plan.app = { ...road.plan.app, env: [...road.plan.app.env, added] };
    const { outcome, said } = await run(road, "generated_values.json", "this app's", false);
    expect(outcome).toBe("silent");
    return said;
  }

  it("names on GitHub a value this computer lacks and the plan counts as new", async () => {
    expect(await withAdded()).toContain(
      "This computer has no value for ADDED_SECRET, so the plan counts it as new, but the app may have one already. `opscrew provision` checks it before it changes anything.",
    );
  });

  it("warns on GitHub without the record of an apply when this computer stored the values", async () => {
    const said = await withAdded({});
    expect(said).toContain("This plan can't tell whether another computer changed");
    expect(said).toContain("This computer has no value for ADDED_SECRET");
  });

  it("lets a token be refused only by a run that changes nothing whatever happens", () => {
    expect(onlyPlans({ planOnly: true })).toBe(true);
    expect(onlyPlans({ planOnly: true, approveHashes: [] })).toBe(true);
    expect(onlyPlans({ planOnly: true, approveHashes: ["a".repeat(64)] })).toBe(false);
    expect(onlyPlans({ approveHashes: [] })).toBe(false);
  });

  it("counts nothing as there for an app that was never applied, and warns of nothing", async () => {
    for (const platform of GIT_PLATFORMS) {
      const road = refusing(platform, 403, true, {});
      const deps = await createTestPhaseDeps({ interactive: false });
      expect(await road.look(deps, road.plan), platform.id).toEqual([]);
      expect(deps.reporter.text(), platform.id).not.toContain("can't tell");
    }
  });

  it.each(platforms)("%s: a 401, or a run that changes something, stops", async (_, platform) => {
    for (const [status, plans] of [
      [401, true],
      [401, false],
      [403, false],
    ] as const) {
      const road = refusing(platform, status, plans);
      const deps = await createTestPhaseDeps({ interactive: false });
      const error = await road.look(deps, road.plan).catch((e: unknown) => e);
      expect(error, `${status}`).toMatchObject({ code: "CREDENTIALS_INVALID" });
      expect(isForbidden(error)).toBe(status === 403);
    }
  });
});

describe("valueState", () => {
  const SEEN: Seen[] = ["none", "same", "other", "there", "among", "newer"];
  it("says of each value whether this computer has the app's", () => {
    const table = Object.fromEntries(
      SEEN.map((seen) => [
        seen,
        [true, false].flatMap((kept) =>
          [true, false].map((known) => valueState({ kept, seen, known, whole: true })),
        ),
      ]),
    );
    // Kept and stored here before, kept only, stored here before only, neither.
    expect(table).toEqual({
      none: ["right", "right", "right", "right"],
      same: ["right", "right", "right", "right"],
      other: ["other", "other", "lost", "lost"],
      there: ["untold", "older", "lost", "lost"],
      among: ["untold", "older", "right", "lost"],
      newer: ["older", "older", "lost", "lost"],
    });
  });

  it("takes no missing value for a new one where the record would not name it", () => {
    expect(valueState({ kept: false, seen: "among", known: true, whole: false })).toBe("lost");
  });

  it("leaves one of the user's own that isn't here to the run, which asks for it", () => {
    const users = { kept: false, known: false, whole: true, users: true };
    expect(valueState({ ...users, seen: "among" })).toBe("right");
    expect(valueState({ ...users, seen: "newer" })).toBe("older");
  });
});
