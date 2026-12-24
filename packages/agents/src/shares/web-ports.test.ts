/**
 * What the web ports of the server a second app shares let in, as applied and as the first app's
 * plan asks, against how this app's website is served (spec 108, FR-10805, FR-10807): every cell
 * says its exact text, or nothing.
 */
import { rm, writeFile } from "node:fs/promises";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { inventoryPlan, secondAppProject } from "../provision/__fixtures__/second-app";
import { readOwnServer, recordOwnServer } from "../shared";
import { ED25519_FINGERPRINT, testPlan } from "../testing";
import { botPlan } from "./__fixtures__/first-apps";
import { exportFacts } from "./facts";
import { siteWebPorts, type WebSources } from "./web-ports";

const site = inventoryPlan();
/** This app's website, by how it is served. */
const SITES = {
  cloudflare: site,
  "cloudflare-any": DeployPlanSchema.parse({
    ...site,
    security: { ...site.security, httpAllowedFrom: "any" },
  }),
  "dns-only": DeployPlanSchema.parse({
    ...site,
    dns: { ...site.dns, proxied: false },
    security: { ...site.security, httpAllowedFrom: "any" },
  }),
  edge: DeployPlanSchema.parse({
    ...site,
    dns: { ...site.dns, provider: "bunny", zone: "example.com", proxied: true },
    security: { ...site.security, httpAllowedFrom: "edge", wafCustomRules: true },
  }),
  tunnel: { ...site, target: { ...site.target, access: "tunnel" } } as DeployPlan,
};
type Site = keyof typeof SITES;

/** The bot `shop`, whose firewall was last applied as `applied` and whose plan asks `planned`. */
function firstPlan(applied: WebSources, planned: WebSources): DeployPlan {
  const plan = botPlan();
  return DeployPlanSchema.parse({
    ...plan,
    target: { ...plan.target, ...(planned === "cloudflare" ? { sharedWeb: "cloudflare" } : {}) },
    deployment: {
      ...plan.deployment,
      ...(applied === "cloudflare" ? { sharedWeb: "cloudflare" } : {}),
    },
  });
}

/** What the first app's project does about it, as a cell names it. */
const STEPS = {
  limit:
    "run `opscrew design`, then `opscrew provision`: its plan then has target.sharedWeb: cloudflare, and the firewall lets only Cloudflare's addresses reach ports 80 and 443.",
  "apply the limit":
    "run `opscrew provision`: its plan already has target.sharedWeb: cloudflare, and the firewall then lets only Cloudflare's addresses reach ports 80 and 443.",
  open: "run `opscrew design`, then `opscrew provision`: its plan then has no target.sharedWeb, and the firewall lets everyone reach ports 80 and 443.",
  "apply the opening":
    "run `opscrew provision`: its plan no longer has target.sharedWeb, and the firewall then lets everyone reach ports 80 and 443.",
} as const;
type Step = keyof typeof STEPS;

/** Applied, planned, then what is said to a site served in each way; `-` for nothing. */
const TABLE: [WebSources, WebSources, Record<Site, Step | "-">][] = [
  [
    "everyone",
    "everyone",
    { cloudflare: "limit", "cloudflare-any": "-", "dns-only": "-", edge: "-", tunnel: "-" },
  ],
  [
    "everyone",
    "cloudflare",
    {
      cloudflare: "apply the limit",
      "cloudflare-any": "-",
      "dns-only": "-",
      edge: "-",
      tunnel: "-",
    },
  ],
  [
    "cloudflare",
    "cloudflare",
    { cloudflare: "-", "cloudflare-any": "-", "dns-only": "open", edge: "open", tunnel: "-" },
  ],
  [
    "cloudflare",
    "everyone",
    {
      cloudflare: "-",
      "cloudflare-any": "-",
      "dns-only": "apply the opening",
      edge: "apply the opening",
      tunnel: "-",
    },
  ],
];

const FOLDER = {
  past: `This site can also be reached past Cloudflare's proxy: the firewall of "shop"'s server lets everyone reach ports 80 and 443.`,
  "cut-off": `This site can't be reached: the firewall of "shop"'s server lets only Cloudflare's addresses reach ports 80 and 443, and this site isn't behind Cloudflare's proxy.`,
};
const FACTS = {
  past: `The facts this app has of "shop"'s server don't say that its firewall lets only Cloudflare's addresses reach ports 80 and 443. If it doesn't yet, this site can also be reached past Cloudflare's proxy.`,
  "cut-off": `The facts this app has of "shop"'s server say that its firewall lets only Cloudflare's addresses reach ports 80 and 443. If it still does, this site can't be reached: it isn't behind Cloudflare's proxy.`,
};

/** Each row and site of {@link TABLE}. */
const cells = TABLE.flatMap(([applied, planned, row]) =>
  (Object.keys(SITES) as Site[]).map((serving) => ({
    applied,
    planned,
    serving,
    step: row[serving],
  })),
);
const kindOf = (step: Step) =>
  step === "limit" || step === "apply the limit" ? "past" : "cut-off";

describe("siteWebPorts (108, FR-10805, FR-10807)", () => {
  it("from the first app's folder: what was applied, what its plan asks, and the step", async () => {
    const s = await secondAppProject();
    for (const { applied, planned, serving, step } of cells) {
      await writeArtifact("plan", s.shared.first.files.plan, firstPlan(applied, planned));
      const told = await siteWebPorts(s.deps, SITES[serving]);
      const cell = `applied ${applied}, planned ${planned}, ${serving}`;
      expect(told, cell).toMatchObject({ applied, planned, serving });
      expect(told?.notice, cell).toEqual(
        step === "-"
          ? undefined
          : {
              kind: kindOf(step),
              message: FOLDER[kindOf(step)],
              step: `In the folder of "shop" (${s.shared.ref.root}), ${STEPS[step]}`,
              // A report the repository keeps names no folder of this computer.
              reported: `In the project of "shop", ${STEPS[step]}`,
            },
      );
    }
  });

  it("from the server's facts, one exported by an older OpsCrew (no sharedWeb) too", async () => {
    const s = await secondAppProject();
    const own = await readOwnServer(s.deps.paths);
    if (own === undefined) throw new Error("the second app has no login");
    for (const { applied, planned, serving, step } of cells) {
      await writeArtifact("plan", s.shared.first.files.plan, firstPlan(applied, planned));
      const facts = await exportFacts({ ...s.shared.deps, paths: s.shared.first });
      if (applied === "everyone" && planned === "everyone") {
        // An older OpsCrew's facts are exactly these.
        expect(JSON.stringify(facts)).not.toContain("sharedWeb");
      }
      await recordOwnServer(s.deps.paths, {
        ...own,
        hostKey: ED25519_FINGERPRINT,
        shares: { facts },
        joined: true,
      });
      const cell = `applied ${applied}, planned ${planned}, ${serving}`;
      const line = `In the project of "shop", ${step === "-" ? "" : STEPS[step]}`;
      const told = await siteWebPorts(s.deps, SITES[serving]);
      expect(told, cell).toMatchObject({ applied, planned, serving });
      expect(told?.notice, cell).toEqual(
        step === "-"
          ? undefined
          : { kind: kindOf(step), message: FACTS[kindOf(step)], step: line, reported: line },
      );
    }
  });

  it("says that it couldn't read the first app's plan, damaged or gone, instead of stopping", async () => {
    const s = await secondAppProject();
    const file = s.shared.first.files.plan;
    const message = `OpsCrew couldn't read the plan of "shop", so it doesn't know whether the firewall of its server lets the right visitors reach ports 80 and 443.`;
    const check = (where: string) =>
      `Check that the ${where} has its plan: \`opscrew status\` there says what is wrong with it.`;
    for (const state of ["damaged", "gone"] as const) {
      if (state === "damaged") await writeFile(file, "schemaVersion: 1\napp: [\n");
      else await rm(file);
      for (const serving of ["cloudflare", "dns-only", "edge"] as const) {
        expect(await siteWebPorts(s.deps, SITES[serving]), `${state}, ${serving}`).toEqual({
          serving,
          notice: {
            kind: "unreadable",
            message,
            step: check(`folder of "shop" (${s.shared.ref.root})`),
            reported: check(`project of "shop"`),
          },
        });
      }
      for (const serving of ["cloudflare-any", "tunnel"] as const) {
        expect((await siteWebPorts(s.deps, SITES[serving]))?.notice).toBeUndefined();
      }
    }
  });

  it("says nothing beside a first app with a website, whose own plan decides", async () => {
    const s = await secondAppProject();
    expect((await siteWebPorts(s.deps, SITES.cloudflare))?.notice).toBeUndefined();
    const first = testPlan({ deployed: true, domain: "shop.example.com" });
    const direct = DeployPlanSchema.parse({ ...first, dns: { ...first.dns, proxied: false } });
    await writeArtifact("plan", s.shared.first.files.plan, direct);
    expect((await siteWebPorts(s.deps, SITES["dns-only"]))?.notice).toBeUndefined();
  });

  it("is about a second app's website only", async () => {
    const s = await secondAppProject();
    expect(await siteWebPorts(s.deps, botPlan())).toBeUndefined();
    expect(await siteWebPorts(s.deps, testPlan({ deployed: true }))).toBeUndefined();
    const { app } = botPlan("inventory");
    const bot = { ...site, app } as DeployPlan;
    expect(await siteWebPorts(s.deps, bot)).toBeUndefined();
  });
});
