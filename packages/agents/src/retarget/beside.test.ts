/**
 * The start of a move onto the server OpsCrew created for another app (feature 030, US6, plan
 * 16.): from every old side retarget moves from, the new side is an own target naming the first
 * app, set up as its second app; design's second-app checks refuse before any change.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { edgeMemoryMb } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { sharedAccessWarning } from "../design/own";
import { monitoredPlan, networked, splitPlan } from "../network/__fixtures__/plans";
import {
  appMemoryMb,
  readServerAddresses,
  SYSTEM_RESERVE_MB,
  serverAddressesFile,
  updateServerAddresses,
} from "../shared";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { exportFacts } from "../shares/facts";
import { OLD_IPV4, OLD_IPV6, provisioned, secondAppRecord, testKeyPair } from "../testing";
import {
  type BesideStart,
  besideStart,
  everythingSeen,
  FIRST,
  FIRST_ADDRESS,
  type FirstAppOptions,
  firstAppServer,
  type OldSide,
  printed,
} from "./__fixtures__/beside";
import { besideFirstApp } from "./beside";
import { runRetarget } from "./run";
import { startMove } from "./start";
import type { RetargetOptions, RetargetSummary } from "./types";

/** The move's state on this computer and in the repository: what a refusal leaves as it was. */
async function snapshot(h: BesideStart): Promise<string> {
  const local = await readFile(serverAddressesFile(h.paths), "utf8").catch(() => "");
  return `${await readFile(h.paths.files.plan, "utf8")}\n${local}`;
}

/** The options of a move beside `blog`. */
function beside(h: BesideStart, more: RetargetOptions = {}): RetargetOptions {
  return { services: h.services, to: "own", sharedServer: h.first.ref, ...more };
}

/** Runs `opscrew retarget` beside `blog`; the error it stops with. */
async function refused(h: BesideStart, more: RetargetOptions = {}): Promise<OpsCrewError> {
  const error = await runRetarget(h.deps, beside(h, more)).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const OLD_SIDES: readonly OldSide[] = ["hetzner", "contabo", "own", "portainer", "shared"];

describe.skipIf(!findExecutable("git"))(
  "a move onto the server OpsCrew created for another app",
  () => {
    it.each(OLD_SIDES)(
      "from %s: starts with the first app's server as the new side, at no server cost",
      async (from) => {
        const h = await besideStart(from);
        let summary: RetargetSummary | undefined;
        const session = await startMove(
          h.deps,
          h.plan,
          beside(h, {
            confirmStart: async (s) => {
              summary = s;
              return true;
            },
          }),
        );
        expect(session.plan.target).toEqual({
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          edge: "caddy",
          shares: { app: FIRST, provider: "hetzner" },
        });
        expect(session.plan.retarget).toMatchObject({
          step: "started",
          from: { target: h.plan.target },
        });
        expect(summary?.extraMonthly.amount).toBe(0);
        expect(summary?.steps[1]).toContain(`Set up the app beside "${FIRST}" on its server`);
        // The proxy there keeps serving the first app: it is only reloaded at the switch.
        expect(summary?.steps[2]).toContain(
          `Point the GitHub deploy secrets at the server of "${FIRST}"`,
        );
        expect(summary?.steps[2]).toContain(
          `the proxy there keeps serving "${FIRST}", and is reloaded for the app once DNS switches.`,
        );
        expect(summary?.steps[2]).not.toContain("stays stopped");
        const text = h.reporter.text();
        expect(text).toContain(`to the Hetzner Cloud server of "${FIRST}" (beside it)`);
        expect(text).toContain("Memory limits: the app");
        expect(text).toContain(`"${FIRST}"`);
        expect(text).toContain(`No server price: the server is "${FIRST}"'s, which pays for it.`);
        expect(text).toContain(sharedAccessWarning(FIRST));
        // Nothing changed on the first app's server: only its look, as its deploy login.
        expect(h.server.applies).toEqual([]);
        expect(h.server.inspections).toBe(1);
        // The new side's login is the second app's: the first app's address, its pinned key, the
        // reference to its folder; this app's own deploy key, never the first app's.
        const local = await readServerAddresses(h.paths);
        expect(local.own).toEqual({
          host: FIRST_ADDRESS.ipv4,
          port: 22,
          user: "deploy",
          agent: false,
          keyPath: h.paths.files.deployKey,
          shares: h.first.ref,
          hostKey: expect.stringMatching(/^SHA256:/),
        });
        expect(local.retarget?.next).toEqual(FIRST_ADDRESS);
        expect(local.retarget?.from?.ipv4).toBe(OLD_IPV4);
        if (from === "own" || from === "shared")
          expect(local.retarget?.fromOwn?.host).toBe(OLD_IPV4);
        const committed = await readFile(h.paths.files.plan, "utf8");
        for (const address of [FIRST_ADDRESS.ipv4, FIRST_ADDRESS.ipv6, OLD_IPV4, OLD_IPV6]) {
          expect(committed).not.toContain(address);
        }
        expect(await printed(h)).not.toContain(FIRST_ADDRESS.ipv4);
        const seen = await everythingSeen(h);
        expect(seen).not.toContain(h.first.key);
        expect(await readFile(serverAddressesFile(h.paths), "utf8")).not.toContain(
          h.first.paths.files.deployKey,
        );
      },
    );

    it("goes beside a bot, whose server has no website yet, and brings the reverse proxy (108)", async () => {
      const h = await besideStart("hetzner", { first: { bot: true } });
      const session = await startMove(
        h.deps,
        h.plan,
        beside(h, { confirmStart: async () => true }),
      );
      expect(session.plan.target).toMatchObject({
        provider: "own",
        shares: { app: FIRST, provider: "hetzner" },
      });
      expect(h.server.applies).toEqual([]);
    });

    it("warns below 15% free and goes on, counting the first app's limits and the other apps' records", async () => {
      const other = secondAppRecord({ app: "wiki", memoryMb: 256 });
      const h = await besideStart("hetzner");
      const limits =
        appMemoryMb(h.plan) + appMemoryMb(h.first.plan) + other.memoryMb + edgeMemoryMb("caddy");
      // About 10% stays free after the system's reserve.
      h.server.facts = firstAppServer({
        memoryGb: (Math.ceil(limits / 0.9) + SYSTEM_RESERVE_MB) / 1024,
        apps: [other],
      });
      await startMove(h.deps, h.plan, beside(h));
      const warned = h.reporter.text();
      expect(warned).toContain(`The server of "${FIRST}" keeps only`);
      expect(warned).toContain("% of its memory free after the memory limits of this app");
      expect(warned).toContain(`"${FIRST}" ${appMemoryMb(h.first.plan)} MB`);
      expect(warned).toContain(`"wiki" 256 MB`);
      expect(h.server.applies).toEqual([]);
    });
  },
);

/** What changes a refusal's run: a move beside `blog` from a Hetzner server, then `change`. */
interface Refusal {
  what: string;
  first?: FirstAppOptions;
  change?: (h: BesideStart) => Promise<void>;
  says: string;
  hint?: string;
}

/** The moving app's plan, changed by `edit`. */
async function editPlan(h: BesideStart, edit: (plan: DeployPlan) => object): Promise<void> {
  const plan = DeployPlanSchema.parse(edit(h.plan));
  await writeArtifact("plan", h.paths.files.plan, plan);
  h.plan = plan;
}

/**
 * `blog`'s plan changed by `edit`, whose last apply recorded nothing of the web ports, and in its
 * folder the files a provision rendered for them (`web`), which one that is waiting, declined or
 * failed leaves there too.
 */
async function redesignFirst(
  h: BesideStart,
  edit: (plan: DeployPlan) => object,
  web?: string[],
): Promise<void> {
  const { webPortsOpenTo: _record, ...deployment } = h.first.plan.deployment;
  const plan = DeployPlanSchema.parse({ ...edit(h.first.plan), deployment });
  await writeArtifact("plan", h.first.paths.files.plan, plan);
  if (web === undefined) return;
  const dir = join(h.first.ref.root, plan.infra.dir);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "terraform.tfvars.json");
  await writeFile(file, `${JSON.stringify({ http_allowed_cidrs: web })}\n`);
}

/** `blog` in front of whose website `edge` is. */
const behindEdge = (edge: "bunny" | "fastly") => (plan: DeployPlan) => ({
  ...plan,
  dns: { ...plan.dns, provider: "bunny", ...(edge === "bunny" ? {} : { edge }), proxied: true },
  security: { ...plan.security, httpAllowedFrom: "edge" },
});

const UNKNOWN_FIREWALL = `OpsCrew doesn't know whom the firewall of the server of "${FIRST}" lets reach ports 80 and 443`;

const REFUSALS: readonly Refusal[] = [
  {
    what: "a first app that is not provisioned on this computer",
    change: async (h) => rm(h.first.paths.files.plan),
    says: "has no OpsCrew plan on this computer",
  },
  {
    what: "the server the app already runs on",
    change: async (h) => {
      await updateServerAddresses(h.paths, (current) => ({
        ...current,
        deployment: FIRST_ADDRESS,
      }));
    },
    says: "shop already runs on that server, so there is nothing to move.",
  },
  {
    what: "another proxy than the first app's server runs",
    first: { edge: "nginx" },
    says: `This app's proxy is Caddy (target.edge in opscrew/plan.yaml), and the server of "${FIRST}" runs nginx for every app on it.`,
    hint: "target.edge: nginx",
  },
  {
    what: "another way of serving",
    first: { proxied: false },
    change: async (h) => editPlan(h, (plan) => ({ ...plan, dns: { ...plan.dns, proxied: true } })),
    says: `"${FIRST}" is served with DNS only, so its server answers everyone on ports 80 and 443, and shop is served behind Cloudflare's proxy`,
  },
  {
    what: "another way of serving than the website beside a bot (108)",
    first: { bot: true },
    change: async (h) => {
      const wiki = secondAppRecord({ app: "wiki" });
      h.server.facts = firstAppServer({ apps: [{ ...wiki, access: "public" }] });
    },
    says: `"wiki" is served with DNS only, so the server answers everyone on ports 80 and 443, and shop is served behind Cloudflare's proxy`,
  },
  {
    what: "a firewall that an earlier website left at Cloudflare's addresses (108)",
    first: { bot: true, proxied: false, limits: ["applied", "planned"] },
    says: `shop's visitors couldn't reach it there: the firewall of the server of "${FIRST}" lets only Cloudflare's addresses reach ports 80 and 443, and shop isn't behind Cloudflare's proxy.`,
    hint: "run `opscrew design`, then `opscrew provision`: its plan then has no target.sharedWeb, and the firewall lets everyone reach ports 80 and 443. Then run `opscrew retarget --to own` again.",
  },
  {
    what: "a firewall that the first app's next provision opens again (108)",
    first: { bot: true, proxied: false, limits: ["applied"] },
    says: "shop's visitors couldn't reach it there",
    hint: "run `opscrew provision`: its plan isn't provisioned yet, and the firewall then lets everyone reach ports 80 and 443. Then run `opscrew retarget --to own` again.",
  },
  {
    what: "a first app behind Fastly, whose addresses alone reach its server (108)",
    change: async (h) => {
      const { plan } = h.first;
      const dns = { ...plan.dns, provider: "bunny", edge: "fastly", proxied: true };
      const behind = provisioned(DeployPlanSchema.parse({ ...plan, dns }));
      await writeArtifact("plan", h.first.paths.files.plan, behind);
    },
    says: `the firewall of the server of "${FIRST}" lets only Fastly's addresses reach ports 80 and 443, and shop isn't behind Fastly's proxy.`,
    hint: `Serve "${FIRST}" behind Cloudflare's proxy too, or give this site a server of its own.`,
  },
  {
    what: "a first app that left Cloudflare's proxy in files no apply followed (108)",
    first: { proxied: false },
    change: async (h) => redesignFirst(h, (plan) => plan, ["0.0.0.0/0", "::/0"]),
    says: UNKNOWN_FIREWALL,
    hint: "run `opscrew provision`: its last run left no record of it, and the firewall then lets everyone reach ports 80 and 443. Then run `opscrew retarget --to own` again.",
  },
  {
    what: "a first app that left Fastly for Cloudflare and is only designed (108)",
    change: async (h) => redesignFirst(h, (plan) => plan, ["151.101.0.0/16"]),
    says: UNKNOWN_FIREWALL,
    hint: "run `opscrew provision`: its last run left no record of it, and the firewall then lets only Cloudflare's addresses reach ports 80 and 443. Then run `opscrew retarget --to own` again.",
  },
  {
    what: "a first app that left Cloudflare's proxy, whose last apply still held the ports to it (108)",
    first: { proxied: false },
    change: async (h) =>
      writeArtifact("plan", h.first.paths.files.plan, provisioned(h.first.plan, "cloudflare")),
    says: `the firewall of the server of "${FIRST}" lets only Cloudflare's addresses reach ports 80 and 443, and shop isn't behind Cloudflare's proxy.`,
    hint: "run `opscrew provision`: its plan isn't provisioned yet, and the firewall then lets everyone reach ports 80 and 443.",
  },
  {
    what: "a first app that left Fastly for Cloudflare, whose last apply was Fastly's (108)",
    change: async (h) =>
      writeArtifact("plan", h.first.paths.files.plan, provisioned(h.first.plan, "fastly")),
    says: `the firewall of the server of "${FIRST}" lets only Fastly's addresses reach ports 80 and 443, and shop isn't behind Fastly's proxy.`,
    hint: "run `opscrew provision`: its plan isn't provisioned yet, and the firewall then lets only Cloudflare's addresses reach ports 80 and 443.",
  },
  {
    what: "a site with DNS only beside a first app behind Bunny.net (108)",
    first: { proxied: false },
    change: async (h) => redesignFirst(h, behindEdge("bunny")),
    says: `"${FIRST}" is served behind Bunny.net's proxy, and shop is served with DNS only: the apps on one server are served the same way`,
  },
  {
    what: "a site with DNS only beside a first app behind Fastly (108)",
    first: { proxied: false },
    change: async (h) => redesignFirst(h, behindEdge("fastly")),
    says: `"${FIRST}" is served behind Fastly's proxy, so its server's firewall lets web traffic in only from Fastly, and shop is served with DNS only`,
  },
  {
    what: "Beszel, which watches the whole server",
    change: async (h) =>
      editPlan(h, (plan) => ({
        ...plan,
        observability: {
          ...plan.observability,
          beszel: {
            enabled: true,
            version: "0.21.1",
            mode: "hub",
            access: "local",
            memoryMb: { hub: 128, agent: 64, proxy: 32 },
          },
        },
      })),
    says: `shop runs Beszel, which changes the whole server, and the server of "${FIRST}" is that app's`,
    hint: "`opscrew addon disable beszel`",
  },
  {
    what: "Portainer, which runs on the whole server",
    change: async (h) =>
      editPlan(h, (plan) => ({
        ...plan,
        portainer: { enabled: true, version: "2.45.2", access: "local" },
      })),
    says: `shop runs Portainer, which changes the whole server, and the server of "${FIRST}" is that app's`,
    hint: "Turn it off first (`opscrew portainer disable`)",
  },
  {
    what: "self-hosted monitoring on the app's server",
    change: async (h) =>
      editPlan(h, (plan) => ({
        ...plan,
        observability: {
          ...plan.observability,
          monitoring: monitoredPlan({ on: "app" }).observability?.monitoring,
        },
      })),
    says: `shop runs self-hosted monitoring, which changes the whole server, and the server of "${FIRST}" is that app's`,
    hint: "`opscrew addon disable monitoring`",
  },
  {
    what: "services on other servers, on a private network",
    change: async (h) => {
      const { plan } = networked(splitPlan());
      await editPlan(h, () => plan);
    },
    says: `shop runs services on other servers (data), which changes the whole server, and the server of "${FIRST}" is that app's`,
    hint: "Move shop to a server of its own instead (`opscrew retarget --to <provider>`).",
  },
  {
    what: "a private network for the user's devices",
    change: async (h) =>
      editPlan(h, (plan) => ({
        ...plan,
        network: {
          range: "10.200.4.0/24",
          members: [
            {
              name: "app",
              address: "10.200.4.1",
              port: 51820,
              publicKey: testKeyPair("app").publicKey,
            },
          ],
          devices: [
            {
              name: "laptop",
              address: "10.200.4.100",
              publicKey: testKeyPair("laptop").publicKey,
              addedAt: "2026-11-01T00:00:00.000Z",
            },
          ],
        },
      })),
    says: `shop has a private network for your devices, which changes the whole server, and the server of "${FIRST}" is that app's`,
    hint: "Move shop to a server of its own instead",
  },
  {
    what: "too little free disk for the app's images and updates",
    change: async (h) => {
      h.server.facts = firstAppServer({ diskGb: 20 });
    },
    says: `The server of "${FIRST}" has 20 GB of free disk, but OpsCrew plans at least 30 GB of free disk for shop, its images and updates.`,
    hint: `Free up space on the server of "${FIRST}"`,
  },
  {
    what: "too little free disk for the data the window copies there",
    change: async (h) => {
      // Room for the app's images and updates, but not for its database and dump beside them.
      h.server.facts = firstAppServer({ diskGb: 30 });
    },
    says: `The server of "${FIRST}" has 30 GB of free disk, and the move puts 100.0 MB of the app's data there (its database twice while its dump is restored), beside the 30 GB OpsCrew keeps free for the app's images and updates.`,
    hint: "`--empty <service>`",
  },
  {
    what: "a kernel setting its services need, which the first app's setup owns",
    change: async (h) =>
      editPlan(h, (plan) => ({
        ...plan,
        services: [
          ...plan.services,
          {
            kind: "opensearch",
            version: "3.9",
            memoryMb: 1024,
            reason: "The app uses OpenSearch.",
            licence: "Apache-2.0",
          },
        ],
      })),
    says: "vm.max_map_count",
  },
  {
    what: "the first app's name",
    change: async (h) => editPlan(h, (plan) => ({ ...plan, app: { ...plan.app, name: FIRST } })),
    says: `This app is named "${FIRST}", like the app whose server this is`,
  },
  {
    what: "a name read as one of the first app's previews",
    change: async (h) =>
      editPlan(h, (plan) => ({ ...plan, app: { ...plan.app, name: `${FIRST}-pr-3` } })),
    says: `is how OpsCrew names a preview of "${FIRST}"`,
  },
  {
    what: "a hostname another app on the server serves",
    change: async (h) => {
      h.server.facts = firstAppServer({
        apps: [{ ...secondAppRecord({ app: "wiki" }), hostnames: ["shop.example.com"] }],
      });
    },
    says: 'The OpsCrew app "wiki" on this server already serves shop.example.com',
  },
  {
    what: "a record on the server OpsCrew can't read",
    change: async (h) => {
      h.server.facts = { ...firstAppServer(), apps: [{ name: "wiki", record: null }] };
    },
    says: `The server of "${FIRST}" also runs "wiki", whose record there OpsCrew can't read`,
  },
  {
    what: "too little memory beside the first app",
    change: async (h) => {
      h.server.facts = firstAppServer({ memoryGb: 1 });
    },
    says: `The server of "${FIRST}" has 1024 MB of memory. After 384 MB for the system`,
    hint: "or name the folder of another app whose server has more memory free; then run `opscrew retarget --to own` again.",
  },
  {
    what: "a native game, which joins another app's server only as a second app (094 T9412)",
    change: async (h) =>
      editPlan(h, (plan) => {
        const native = DeployPlanSchema.parse({
          ...plan,
          deploy: { ...plan.deploy, strategy: "recreate" },
          gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "vhserver" } },
        });
        return {
          ...native,
          deployment: {
            ...native.deployment,
            provisionedPlanSha256: provisionedPlanSha256(native, "0.2.18"),
            provisionedBy: "0.2.18",
          },
        };
      }),
    says: "shop is a native game (gameServer.runtime: linuxgsm), and `opscrew retarget` doesn't move one onto another app's server.",
    hint: "Provision it as a second app there instead",
  },
];

describe.skipIf(!findExecutable("git"))(
  "a move onto another app's server refuses before any change, as design refuses a second app",
  () => {
    it.each(REFUSALS)("refuses $what", async ({ first, change, says, hint }) => {
      const h = await besideStart("hetzner", first === undefined ? {} : { first });
      await change?.(h);
      const before = await snapshot(h);
      const error = await refused(h);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(says);
      expect(error.message).toMatch(/Nothing was changed\.$/);
      // Each says what to do next.
      expect(error.hint).toContain(hint ?? "");
      expect(error.hint?.length ?? 0).toBeGreaterThan(20);
      // Nothing changed here, in the cloud or on either server.
      expect(await snapshot(h)).toBe(before);
      expect(h.server.applies).toEqual([]);
      expect(h.events.filter((e) => e.type === "apply" || e.type === "approval")).toEqual([]);
      expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();
      const text = `${await printed(h)}\n${error.message}\n${error.hint ?? ""}`;
      for (const address of [FIRST_ADDRESS.ipv4, OLD_IPV4]) expect(text).not.toContain(address);
      expect(await everythingSeen(h)).not.toContain(h.first.key);
    });
  },
);

describe.skipIf(!findExecutable("git"))(
  "a move beside an app this computer knows only by the server's facts",
  () => {
    it("stops before any change, saying the move needs that app's folder on this computer", async () => {
      const h = await besideStart("hetzner");
      const facts = await exportFacts({ ...h.deps, paths: h.first.paths });
      const before = await snapshot(h);
      const error = await besideFirstApp(
        h.deps,
        { plan: h.plan, ref: { facts }, from: undefined },
        h.services,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          new RegExp(
            `^Moving \\S+ beside another app needs the repository folder of "${FIRST}" on this computer, .* Nothing was changed\\.$`,
          ),
        ),
        hint: expect.stringContaining("server.shares naming that app's repository folder"),
      });
      expect(await snapshot(h)).toBe(before);
      expect(h.server.applies).toEqual([]);
      const { message, hint } = error as OpsCrewError;
      expect(`${message}\n${hint ?? ""}`).not.toContain(FIRST_ADDRESS.ipv4);
      expect(await everythingSeen(h)).not.toContain(h.first.key);
    });

    it("stops the same way when that app's folder isn't on this computer (#783)", async () => {
      const h = await besideStart("hetzner");
      const before = await snapshot(h);
      const root = join(tmpdir(), "opscrew-no-such-folder", "shop");
      const error = await besideFirstApp(
        h.deps,
        { plan: h.plan, ref: { root, environment: "prod" }, from: undefined },
        h.services,
      ).catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /^Moving \S+ beside another app needs the repository folder .*that folder isn't on this computer\. Nothing was changed\.$/,
        ),
      });
      expect(`${(error as OpsCrewError).message} ${(error as OpsCrewError).hint}`).not.toContain(
        root,
      );
      expect(await snapshot(h)).toBe(before);
      expect(h.server.applies).toEqual([]);
    });
  },
);
