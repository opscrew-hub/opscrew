/**
 * A move onto the server OpsCrew created for another app, step by step (feature 030, US6, plan
 * 16.): the new side's host plan is the second app's, through the first app's deploy login and
 * approved by its hash; deploy, copy and switch run as for any own new side, with the shared edge
 * kept running; `--abort` removes only the moving app's parts there and `--finish` the old side
 * through its usual path.
 */
import { readFile } from "node:fs/promises";
import { findExecutable } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { sharedAccessWarning } from "../design/own";
import { BEFORE } from "../provision/__fixtures__/second-app";
import { readServerAddresses, serverAddressesFile } from "../shared";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { APP, ED25519, OLD_IDS, OLD_IPV4, OLD_IPV6, provisioned, TOKENS } from "../testing";
import { crashAfter, expectGated, trail } from "./__fixtures__/assert";
import {
  type BesidePair,
  type BesideStart,
  besidePair,
  besideStart,
  everythingSeen,
  FIRST,
  FIRST_ADDRESS,
  IMAGE_FILES,
  KEPT_FILES,
  KEPT_FOLDER,
  limitedBot,
  mergeDeployFiles,
  mountKeptFolder,
  OLD_FIRST,
  type OldSide,
  printed,
  useOldServer,
} from "./__fixtures__/beside";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import { runRetarget } from "./run";
import { switchStep } from "./switch";

/** The `-i` key files of the ssh calls of `h`'s runner, from call `from` on. */
function keyFiles(h: BesideStart | BesidePair, from = 0): string[] {
  const calls = (h.deps.runner as unknown as { calls: { command: string; args: string[] }[] })
    .calls;
  return calls
    .slice(from)
    .filter((call) => call.command === "ssh")
    .flatMap((call) => {
      const at = call.args.indexOf("-i");
      return at < 0 ? [] : [call.args[at + 1] as string];
    });
}

/** The ssh calls so far. */
function sshCalls(h: BesideStart | BesidePair): number {
  return (h.deps.runner as unknown as { calls: unknown[] }).calls.length;
}

/** The files of the kept folder's volume on the Docker at `ip`. */
function keptFiles(h: BesideStart, ip: string): string[] {
  const volume = h.hosts.docker(ip).volumes.get(`${APP}_files`);
  return [...(volume?.files.keys() ?? [])].filter(Boolean).sort();
}

/** The operations on the first app's server, by the move's trail. */
function opsOnFirstServer(h: BesideStart | BesidePair): string[] {
  return h.events.flatMap((e) =>
    e.type === "remote" && e.host === FIRST_ADDRESS.ipv4 ? [e.op] : [],
  );
}

/** The steps a second app's host plans may hold: its own parts only. */
const OWN_PARTS = ["deploy-key", "app-dirs", "app-record", "drills", "github-runner"];

/**
 * The first app's parts are in no plan the first app's server got: every step is one of the
 * moving app's own, for that app.
 */
function expectOnlyTheMovingApp(h: BesideStart | BesidePair): void {
  for (const { plan } of h.server.applies) {
    expect(plan.app).toBe(APP);
    for (const step of plan.steps) {
      expect(OWN_PARTS).toContain(step.id);
      expect([undefined, APP]).toContain(step.params.app);
    }
  }
}

/** No address, key or token where none belongs, and the first app's deploy key nowhere. */
async function expectNoLeaks(h: BesideStart | BesidePair): Promise<void> {
  expectOnlyTheMovingApp(h);
  const shown = await printed(h);
  const movingKey = (await readFile(h.paths.files.deployKey, "utf8")).trim();
  for (const secret of [
    OLD_IPV4,
    OLD_IPV6,
    FIRST_ADDRESS.ipv4,
    FIRST_ADDRESS.ipv6 ?? "",
    movingKey,
    h.first.key,
    h.first.paths.files.deployKey,
    TOKENS.HCLOUD_TOKEN,
    TOKENS.CLOUDFLARE_API_TOKEN,
  ]) {
    expect(shown).not.toContain(secret);
  }
  // The first app's deploy key is read by its path only: never copied, sent or recorded here.
  expect(await everythingSeen(h)).not.toContain(h.first.key);
  const local = await readFile(serverAddressesFile(h.paths), "utf8");
  expect(local).not.toContain(h.first.paths.files.deployKey);
  expect(JSON.stringify([...h.github.secrets.values()])).not.toContain(
    h.first.paths.files.deployKey,
  );
}

describe.skipIf(!findExecutable("git"))(
  "a whole move from a Hetzner server beside another app",
  () => {
    it("sets the app up as the server's second app, deploys, copies and switches, then --finish deletes the old server", async () => {
      const h = await besideStart("hetzner");
      // The app's kept folder (its runtime installs) is on the old side; the new side's deploy
      // makes its volume, which Docker seeds from the image.
      mountKeptFolder(h, OLD_IPV4, KEPT_FILES);
      const deploy = h.hosts.deploy.bind(h.hosts);
      h.hosts.deploy = (ip, image) => {
        const deployed = deploy(ip, image);
        mountKeptFolder(h, ip, IMAGE_FILES);
        return deployed;
      };
      const proposed = await runRetarget(h.deps, {
        services: h.services,
        to: "own",
        sharedServer: h.first.ref,
        confirmStart: async () => true,
      });
      // The site there says whose header it believes, so GitHub's files change first.
      expect(proposed).toMatchObject({ step: "created", done: false });
      const site = "refs/heads/opscrew/deploy-setup:opscrew/runtime/edge/sites/shop.caddy";
      expect(await h.git(h.bare, "show", site)).toContain("request_header @opscrew_not_from_edge");
      await mergeDeployFiles(h);
      const result = await runRetarget(h.deps, { services: h.services });
      expect(result).toMatchObject({ step: "switched", done: true });
      expectGated(h.events);

      // One host plan on the first app's server: the second app's, approved by its hash.
      expect(h.server.applies).toHaveLength(1);
      const [setup] = h.server.applies;
      expect(setup?.plan.purpose).toBe("setup");
      expect(setup?.plan.steps.map((step) => step.id)).toEqual([
        "deploy-key",
        "app-dirs",
        "app-record",
      ]);
      expect(setup?.options.rootImage).toBe(SECOND_APP_ROOT_IMAGE);
      const approval = h.handler.requests.find((r) => r.kind === "host-apply");
      expect(approval?.planHash).toBe(setup?.options.approvedHash);
      expect(approval?.details).toContain(sharedAccessWarning(FIRST));
      // Only the app's own key line is added: every line there before stays, in its order.
      const key = (await readFile(h.paths.files.deployKeyPub, "utf8")).trim();
      expect(h.server.facts.deployUser?.keys).toEqual([...BEFORE, key]);
      expect(h.server.facts.apps.map((app) => [app.name, app.record?.shares])).toEqual([
        [APP, { app: FIRST }],
      ]);
      // Logged in with the first app's deploy key (read by path) until the app's own was there.
      expect(keyFiles(h)).toContain(h.first.paths.files.deployKey);
      const local = await readServerAddresses(h.paths);
      expect(local.own).toMatchObject({ shares: h.first.ref, joined: true });

      // The deploy secrets point at the first app's server, with the app's own key.
      expect(h.github.secrets.get("OPSCREW_HOST")).toBe(FIRST_ADDRESS.ipv4);
      expect(h.github.secrets.get("OPSCREW_SSH_KNOWN_HOSTS")).toBe(
        `${FIRST_ADDRESS.ipv4} ssh-ed25519 ${ED25519}\n`,
      );
      expect(h.github.secrets.get("OPSCREW_SSH_PRIVATE_KEY")).toBe(
        await readFile(h.paths.files.deployKey, "utf8"),
      );
      // The shared edge never stops there: it is reloaded once DNS switched.
      const ops = opsOnFirstServer(h);
      expect(ops).toContain("reload edge");
      expect(ops.filter((op) => /^(stop|start) (caddy|nginx)$/.test(op))).toEqual([]);
      expect(h.reporter.text()).toContain("other apps there use it too");
      // The first app's container was never touched.
      const blog = [...h.hosts.docker(FIRST_ADDRESS.ipv4).containers.values()].find(
        (c) => c.name === `${FIRST}-app-1`,
      );
      expect(blog?.state).toBe("running");

      // The window copied the database and the kept folder as they are, never seeded anew.
      expect(h.hosts.host(FIRST_ADDRESS.ipv4).db).toBe("orders before the move");
      expect(keptFiles(h, FIRST_ADDRESS.ipv4)).toEqual(keptFiles(h, OLD_IPV4));
      expect(keptFiles(h, FIRST_ADDRESS.ipv4)).toEqual(Object.keys(KEPT_FILES).sort());
      const copied = h.hosts.docker(FIRST_ADDRESS.ipv4).volumes.get(`${APP}_files`);
      for (const [name, entry] of Object.entries(KEPT_FILES)) {
        expect(copied?.files.get(name)?.data?.toString()).toBe(entry.data?.toString());
      }
      expect(copied?.files.has("seeded-from-the-image.txt")).toBe(false);
      const window = h.handler.requests.find((r) => r.title.startsWith("Maintenance window"));
      expect(window?.details).toContain(`the app's data at ${KEPT_FOLDER}`);

      // No server was created: the infrastructure plans renamed the old one and switched DNS only.
      expect(trail(h.events).filter((line) => line.startsWith("apply"))).toEqual([
        "apply moves=3",
        "apply updates=2",
      ]);
      expect(h.engine.dnsServer()?.ipv4).toBe(FIRST_ADDRESS.ipv4);
      const moving = await readArtifact("plan", h.paths.files.plan);
      expect(moving.target).toMatchObject({
        provider: "own",
        shares: { app: FIRST, provider: "hetzner" },
      });
      expect(moving.cost.monthly.amount).toBe(0);

      // --finish deletes the old server through its usual path, and nothing on the first app's.
      const finished = await finishRetarget(h.deps, { services: h.services, confirm: h.confirm });
      expect(finished).toMatchObject({ step: "finished", done: true });
      expect(h.engine.state.servers.server_previous).toBeUndefined();
      expect(h.server.applies).toHaveLength(1);
      expectGated(h.events, true);
      const after = await readServerAddresses(h.paths);
      // The reference is the app's from now on, as after a second app's provision.
      expect(after.own).toMatchObject({ shares: h.first.ref, joined: true });
      expect(after.deployment).toEqual(FIRST_ADDRESS);
      expect(after.retarget).toBeUndefined();
      const plan = await readArtifact("plan", h.paths.files.plan);
      expect(plan.retarget).toBeUndefined();
      expect(plan.target).toMatchObject({ shares: { app: FIRST } });
      await expectNoLeaks(h);
    });

    it("--abort before the switch removes only the app's parts there, and DNS stays on the old server", async () => {
      const h = await besideStart("hetzner");
      const proposed = await runRetarget(h.deps, {
        services: h.services,
        to: "own",
        sharedServer: h.first.ref,
        confirmStart: async () => true,
      });
      expect(proposed).toMatchObject({ step: "created", done: false });
      await mergeDeployFiles(h);
      crashAfter(h, "deployed");
      await expect(runRetarget(h.deps, { services: h.services })).rejects.toThrow("interrupted");
      const calls = sshCalls(h);
      const result = await abortRetarget(h.deps, { services: h.services, confirm: h.confirm });
      expect(result).toMatchObject({ step: "aborted", done: true });

      expect(h.server.applies.map((a) => a.plan.purpose)).toEqual(["setup", "teardown"]);
      const teardown = h.server.applies[1];
      const ids = teardown?.plan.steps.map((step) => step.id) ?? [];
      expect(ids).toContain("deploy-key");
      for (const shared of ["edge", "check-key", "portainer"]) expect(ids).not.toContain(shared);
      expect(teardown?.plan.steps.find((s) => s.id === "app-dirs")?.params).toMatchObject({
        runAs: "login",
        image: IMAGES.busybox.ref,
      });
      // authorized_keys holds exactly the lines it held before; the first app stays.
      expect(h.server.facts.deployUser?.keys).toEqual(BEFORE);
      expect(h.server.facts.apps).toEqual([]);
      const request = h.handler.requests.find(
        (r) => r.kind === "host-apply" && r.allowDestroy === true,
      );
      expect(request).toMatchObject({ confirmPhrase: APP });
      expect(request?.details).toContain(
        `The server is the one OpsCrew created for "${FIRST}", and it stays until that app's \`opscrew destroy\`.`,
      );
      // The teardown logged in with the app's own key, never the first app's.
      const used = keyFiles(h, calls);
      expect(used.length).toBeGreaterThan(0);
      expect(used.every((file) => file === h.paths.files.deployKey)).toBe(true);
      // DNS never left the old server; only its rename was undone.
      expect(h.engine.state.dns).toBe(OLD_IDS.hetzner);
      expect(trail(h.events).filter((line) => line.startsWith("apply"))).toEqual([
        "apply moves=3",
        "apply moves=3",
      ]);
      // The reference is gone with the new side's login.
      const local = await readServerAddresses(h.paths);
      expect(local.own).toBeUndefined();
      expect(local.retarget).toBeUndefined();
      expect((await readArtifact("plan", h.paths.files.plan)).target.provider).toBe("hetzner");
      await expectNoLeaks(h);
    });
  },
);

describe.skipIf(!findExecutable("git"))("a website's move beside a bot (108)", () => {
  const beside = (h: BesideStart) => ({
    services: h.services,
    to: "own" as const,
    sharedServer: h.first.ref,
    confirmStart: async () => true,
  });
  const limit = (h: BesideStart) =>
    `n the folder of "${FIRST}" (${h.first.ref.root}), run \`opscrew design\`, then \`opscrew provision\`: its plan then has target.sharedWeb: cloudflare, and the firewall lets only Cloudflare's addresses reach ports 80 and 443.`;

  it("behind Cloudflare: the summary, the switch and --finish name the step that closes the way past it", async () => {
    const h = await besideStart("hetzner", { first: { bot: true } });
    await runRetarget(h.deps, beside(h));
    await mergeDeployFiles(h);
    const result = await runRetarget(h.deps, { services: h.services });
    expect(result).toMatchObject({ step: "switched", done: true });
    expect(h.reporter.text()).toContain(
      `Once ${APP} runs there, everyone can also reach it past Cloudflare's proxy: the firewall of the server of "${FIRST}" lets everyone reach ports 80 and 443. After the switch, i${limit(h)}`,
    );
    const line = `This site can also be reached past Cloudflare's proxy: the firewall of "${FIRST}"'s server lets everyone reach ports 80 and 443. I${limit(h)}`;
    expect(result.next).toContain(line);
    const finished = await finishRetarget(h.deps, { services: h.services, confirm: h.confirm });
    expect(finished.next).toContain(line);
  });

  it("with DNS only: stops before the window and the switch when the firewall was limited meanwhile", async () => {
    const h = await besideStart("hetzner", { first: { bot: true, proxied: false } });
    const first = (limits: Parameters<typeof limitedBot>[0]) =>
      writeArtifact("plan", h.first.paths.files.plan, limitedBot(limits));
    crashAfter(h, "deployed");
    await expect(runRetarget(h.deps, beside(h))).rejects.toThrow("interrupted");
    await first(["applied", "planned"]);
    const mark = h.events.length;
    await expect(runRetarget(h.deps, beside(h))).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `OpsCrew didn't switch ${APP} to the server of "${FIRST}": its firewall lets only Cloudflare's addresses reach ports 80 and 443, and this site isn't behind Cloudflare's proxy, so its visitors couldn't reach it there.`,
      hint: expect.stringContaining("Or undo the move with `opscrew retarget --abort`."),
    });
    expect(trail(h.events.slice(mark))).toEqual([]);
    const stopped = (await readArtifact("plan", h.paths.files.plan)).retarget;
    expect(stopped?.step).toBe("deployed");
    expect(stopped?.oldAppStoppedAt).toBeUndefined();

    await first([]);
    const result = await runRetarget(h.deps, beside(h));
    expect(result).toMatchObject({ step: "switched", done: true });
    expect(result.next.join("\n")).not.toContain("ports 80 and 443");
  });
});

describe.skipIf(!findExecutable("git"))(
  "the stop before the switch of a site its first app's firewall keeps away (108)",
  () => {
    it("off a lost server: doesn't offer --abort, which such a move refuses", async () => {
      const h = await besidePair("digitalocean");
      await writeArtifact("plan", h.first.paths.files.plan, limitedBot(["applied", "planned"]));
      const { retarget } = h.session.plan;
      const lost = { confirmedAt: "2026-11-01T00:00:00.000Z", proof: "deleted" };
      const direct = { ...h.session.plan.dns, proxied: false };
      const stopped = async () => {
        const error = await switchStep(h.session, {}).catch((e: unknown) => e);
        expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
        return error as { message: string; hint: string };
      };
      h.session.plan = DeployPlanSchema.parse({ ...h.session.plan, dns: direct });
      expect((await stopped()).hint).toContain("Or undo the move with `opscrew retarget --abort`.");
      h.session.plan = DeployPlanSchema.parse({
        ...h.session.plan,
        retarget: { ...retarget, lost },
      });
      const { hint } = await stopped();
      expect(hint).toMatch(/Then run `opscrew retarget` again\.$/);
      expect(hint).not.toContain("--abort");
    });

    it("names Fastly when its addresses alone reach the server", async () => {
      const h = await besidePair("digitalocean");
      const { plan } = h.first;
      await writeArtifact(
        "plan",
        h.first.paths.files.plan,
        provisioned(
          DeployPlanSchema.parse({
            ...plan,
            dns: { ...plan.dns, provider: "bunny", edge: "fastly", proxied: true },
            security: { ...plan.security, httpAllowedFrom: "edge" },
          }),
        ),
      );
      await expect(switchStep(h.session, {})).rejects.toMatchObject({
        message: `OpsCrew didn't switch ${APP} to the server of "${FIRST}": its firewall lets only Fastly's addresses reach ports 80 and 443, and this site isn't behind Fastly's proxy, so its visitors couldn't reach it there.`,
      });
    });
  },
);

/** The old sides the step tests move from (Hetzner's whole move is above). */
const PAIR_SIDES: readonly OldSide[] = ["digitalocean", "own", "portainer", "shared"];

describe.skipIf(!findExecutable("git"))("--abort and --finish of a move beside another app", () => {
  it.each(PAIR_SIDES)(
    "from %s: --abort removes only the app's parts on the first app's server",
    async (from) => {
      const h = await besidePair(from, { step: "deployed" });
      const before = await readServerAddresses(h.paths);
      // What an apply of the move recorded of the new side's web ports.
      const moving = await readArtifact("plan", h.paths.files.plan);
      const deployment = { ...moving.deployment, webPortsOpenTo: "any" as const };
      await writeArtifact("plan", h.paths.files.plan, { ...moving, deployment });
      const result = await abortRetarget(h.deps, { services: h.services, confirm: h.confirm });
      expect(result).toMatchObject({ step: "aborted", done: true });
      expect(h.server.applies.map((a) => a.plan.purpose)).toEqual(["teardown"]);
      expect(h.server.facts.deployUser?.keys).toEqual(BEFORE);
      expect(h.server.facts.apps).toEqual([]);
      const local = await readServerAddresses(h.paths);
      // The old side's login is back in its slot; the new side's, and its reference, are gone.
      expect(local.own).toEqual(
        from === "own" || from === "shared" ? before.retarget?.fromOwn : undefined,
      );
      expect(local.retarget).toBeUndefined();
      const plan = await readArtifact("plan", h.paths.files.plan);
      expect(plan.retarget).toBeUndefined();
      expect(plan.deployment.webPortsOpenTo).toBeUndefined();
      expect(plan.target.provider).toBe(h.plan.retarget?.from.target.provider);
      // A second app's old side keeps its first app's cost item (found live: "Your own server").
      const old = h.plan.retarget?.from.target;
      if (old?.provider === "own" && old.shares !== undefined) {
        expect(plan.cost.breakdown.map((line) => line.item)).toEqual([
          `"${old.shares.app}"'s server (priced with "${old.shares.app}")`,
        ]);
      }
      await expectNoLeaks(h);
    },
  );

  it("--abort before the host plan was applied logs in with the first app's deploy login and finds nothing to remove", async () => {
    const h = await besidePair("own", { step: "renamed" });
    const calls = sshCalls(h);
    const result = await abortRetarget(h.deps, { services: h.services, confirm: h.confirm });
    expect(result).toMatchObject({ step: "aborted", done: true });
    expect(h.server.applies).toEqual([]);
    expect(h.server.facts.deployUser?.keys).toEqual(BEFORE);
    expect(h.reporter.text()).toContain(`Nothing of ${APP} is left on the server of "${FIRST}".`);
    // Its own key is not on the server yet: the first app's deploy key, read by its path.
    expect(keyFiles(h, calls)).toContain(h.first.paths.files.deployKey);
    expect((await readServerAddresses(h.paths)).own?.host).toBe(OLD_IPV4);
    await expectNoLeaks(h);
  });

  it.each(PAIR_SIDES)(
    "from %s: --finish removes the old side through its usual path and keeps the reference",
    async (from) => {
      const h = await besidePair(from, { step: "switched" });
      const old = from === "own" || from === "shared" ? useOldServer(h, from) : undefined;
      const result = await finishRetarget(h.deps, { services: h.services, confirm: h.confirm });
      expect(result).toMatchObject({ step: "finished", done: true });
      if (from === "digitalocean") {
        expect(h.engine.state.servers.server_previous).toBeUndefined();
      }
      if (old !== undefined) {
        expect(old.applies.map((a) => a.plan.purpose)).toEqual(["teardown"]);
        const steps = old.applies[0]?.plan.steps.map((step) => step.id) ?? [];
        // A second app's old side keeps the edge there for its first app.
        if (from === "shared") expect(steps).not.toContain("edge");
        expect(old.facts.apps.find((app) => app.name === APP)).toBeUndefined();
        const request = h.handler.requests.find((r) => r.kind === "host-apply");
        expect(request?.details).toContain(
          from === "shared"
            ? `The server is the one OpsCrew created for "${OLD_FIRST}"`
            : "Your server itself stays",
        );
      }
      // Nothing changed on the first app's server.
      expect(h.server.applies).toEqual([]);
      const local = await readServerAddresses(h.paths);
      expect(local.own).toMatchObject({ shares: h.first.ref, joined: true });
      expect(local.retarget).toBeUndefined();
      expect(local.deployment).toEqual(FIRST_ADDRESS);
      const plan = await readArtifact("plan", h.paths.files.plan);
      expect(plan.retarget).toBeUndefined();
      expect(plan.target).toMatchObject({ provider: "own", shares: { app: FIRST } });
      await expectNoLeaks(h);
    },
  );
});
