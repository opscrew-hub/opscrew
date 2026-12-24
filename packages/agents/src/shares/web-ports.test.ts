/**
 * What the web ports of the server a second app shares let in, as applied and as the first app's
 * plan asks, against how this app's website is served (spec 108, FR-10805, FR-10807): every cell
 * says its exact text, or nothing.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { inventoryPlan, secondAppProject } from "../provision/__fixtures__/second-app";
import { provisionedPlanSha256 } from "../provision/publish";
import { readOwnServer, recordOwnServer } from "../shared";
import { ED25519_FINGERPRINT, testPlan } from "../testing";
import { botPlan } from "./__fixtures__/first-apps";
import { exportFacts } from "./facts";
import { siteWebPorts, type WebSources } from "./web-ports";

const site = inventoryPlan();
/** This app's website, by how it is served. */
const SITES = {
  cloudflare: site,
  "dns-only": DeployPlanSchema.parse({
    ...site,
    dns: { ...site.dns, proxied: false },
    security: { ...site.security, httpAllowedFrom: "any" },
  }),
  // The plan schema refuses another edge provider for a second app today; the answer holds for one.
  edge: { ...site, dns: { ...site.dns, provider: "bunny", zone: "example.com" } } as DeployPlan,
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
  ["everyone", "everyone", { cloudflare: "limit", "dns-only": "-", edge: "-", tunnel: "-" }],
  [
    "everyone",
    "cloudflare",
    {
      cloudflare: "apply the limit",
      "dns-only": "-",
      edge: "-",
      tunnel: "-",
    },
  ],
  ["cloudflare", "cloudflare", { cloudflare: "-", "dns-only": "open", edge: "open", tunnel: "-" }],
  [
    "cloudflare",
    "everyone",
    {
      cloudflare: "-",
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
      expect(await siteWebPorts(s.deps, SITES.tunnel)).toEqual({ serving: "tunnel" });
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

  /** A site of the first app's own, behind Cloudflare's proxy or with DNS only. */
  const ownSite = (proxied: boolean) => {
    const plan = testPlan({ deployed: true, domain: "shop.example.com" });
    return DeployPlanSchema.parse({ ...plan, dns: { ...plan.dns, proxied } });
  };
  const UNPROVISIONED = {
    past: "run `opscrew provision`: its plan isn't provisioned yet, and the firewall then lets only Cloudflare's addresses reach ports 80 and 443.",
    "cut-off":
      "run `opscrew provision`: its plan isn't provisioned yet, and the firewall then lets everyone reach ports 80 and 443.",
  } as const;

  it.each<{
    what: string;
    first: DeployPlan;
    lastRun: WebSources;
    serving: Site;
    applied: WebSources;
    says?: { kind: "past" | "cut-off"; step: string };
  }>([
    {
      what: "gained a website of its own behind the proxy",
      first: ownSite(true),
      lastRun: "everyone",
      serving: "cloudflare",
      applied: "everyone",
      says: { kind: "past", step: UNPROVISIONED.past },
    },
    {
      what: "gained one, and provisioned it",
      first: ownSite(true),
      lastRun: "cloudflare",
      serving: "cloudflare",
      applied: "cloudflare",
    },
    {
      what: "gave up its website behind the proxy",
      first: firstPlan("everyone", "everyone"),
      lastRun: "cloudflare",
      serving: "dns-only",
      applied: "cloudflare",
      says: { kind: "cut-off", step: UNPROVISIONED["cut-off"] },
    },
    {
      what: "gave it up, beside a site behind the proxy",
      first: firstPlan("everyone", "everyone"),
      lastRun: "cloudflare",
      serving: "cloudflare",
      applied: "cloudflare",
    },
    {
      what: "takes its own website from behind the proxy",
      first: ownSite(false),
      lastRun: "cloudflare",
      serving: "dns-only",
      applied: "cloudflare",
      says: { kind: "cut-off", step: UNPROVISIONED["cut-off"] },
    },
    {
      // `opscrew provision --plan-only` writes the files too; an apply would have been recorded.
      what: "asks for the limit, in files that weren't applied",
      first: firstPlan("everyone", "cloudflare"),
      lastRun: "cloudflare",
      serving: "cloudflare",
      applied: "everyone",
      says: { kind: "past", step: STEPS["apply the limit"] },
    },
    {
      what: "has a record, which wins over its files",
      first: firstPlan("cloudflare", "everyone"),
      lastRun: "everyone",
      serving: "dns-only",
      applied: "cloudflare",
      says: { kind: "cut-off", step: STEPS["apply the opening"] },
    },
  ])(
    "reads what the last provision opened from the first app's files when it $what",
    async ({ first, lastRun, serving, applied, says }) => {
      const s = await secondAppProject();
      const { root } = s.shared.ref;
      await writeArtifact("plan", s.shared.first.files.plan, first);
      const dir = join(root, first.infra.dir);
      await mkdir(dir, { recursive: true });
      const cidrs = lastRun === "everyone" ? ["0.0.0.0/0", "::/0"] : ["173.245.48.0/20"];
      await writeFile(
        join(dir, "terraform.tfvars.json"),
        `${JSON.stringify({ http_allowed_cidrs: cidrs })}\n`,
      );
      const told = await siteWebPorts(s.deps, SITES[serving]);
      expect(told?.applied).toBe(applied);
      expect(told?.notice).toEqual(
        says === undefined
          ? undefined
          : {
              kind: says.kind,
              message: FOLDER[says.kind],
              step: `In the folder of "shop" (${root}), ${says.step}`,
              reported: `In the project of "shop", ${says.step}`,
            },
      );
    },
  );

  it("names the way out beside a first app behind another edge provider, which no provision fits", async () => {
    const s = await secondAppProject();
    const behind = async (edge: "bunny" | "fastly") => {
      const plan = ownSite(true);
      const dns = { ...plan.dns, provider: "bunny", ...(edge === "bunny" ? {} : { edge }) };
      const first = DeployPlanSchema.parse({ ...plan, dns });
      await writeArtifact("plan", s.shared.first.files.plan, first);
    };
    const step = (how: string) => `Serve "shop" ${how} too, or give this site a server of its own.`;
    const proxied = step("behind Cloudflare's proxy");
    await behind("bunny");
    expect((await siteWebPorts(s.deps, SITES.cloudflare))?.notice).toEqual({
      kind: "past",
      message: `This site can also be reached past Cloudflare's proxy: "shop" is served through Bunny.net, so the firewall of its server lets everyone reach ports 80 and 443.`,
      step: proxied,
      reported: proxied,
    });
    expect((await siteWebPorts(s.deps, SITES["dns-only"]))?.notice).toBeUndefined();
    await behind("fastly");
    const message = `This site can't be reached: "shop" is served through Fastly, so the firewall of its server lets only Fastly's addresses reach ports 80 and 443.`;
    for (const [serving, how] of [
      ["cloudflare", "behind Cloudflare's proxy"],
      ["dns-only", "with DNS only"],
    ] as const) {
      expect(await siteWebPorts(s.deps, SITES[serving])).toEqual({
        serving,
        notice: { kind: "cut-off", message, step: step(how), reported: step(how) },
      });
    }
    expect((await siteWebPorts(s.deps, SITES.tunnel))?.notice).toBeUndefined();
  });

  it("beside a proxied first app whose firewall is open on purpose: names the setting that closes it", async () => {
    const s = await secondAppProject();
    const plan = ownSite(true);
    const first = DeployPlanSchema.parse({
      ...plan,
      security: { ...plan.security, httpAllowedFrom: "any" },
    });
    const version = "0.2.17";
    const deployment = {
      ...first.deployment,
      provisionedBy: version,
      provisionedPlanSha256: provisionedPlanSha256(first, version),
    };
    await writeArtifact("plan", s.shared.first.files.plan, { ...first, deployment });
    const step =
      "set security.httpAllowedFrom: edge in its plan and run `opscrew provision`: the firewall then lets only Cloudflare's addresses reach ports 80 and 443. Or give this site a server of its own.";
    expect((await siteWebPorts(s.deps, SITES.cloudflare))?.notice).toEqual({
      kind: "past",
      message: FOLDER.past,
      step: `In the folder of "shop" (${s.shared.ref.root}), ${step}`,
      reported: `In the project of "shop", ${step}`,
    });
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
