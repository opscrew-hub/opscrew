/**
 * `opscrew retarget --server-lost app` (feature 105): the app's own server or Portainer is gone for
 * good, and the app is set up again elsewhere. The world's fakes throw on every call that would
 * reach the old side, so a move that needs it anywhere fails here (`w.touched` lists what did).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner, OpsCrewError } from "@opscrew/core";
import { gitCryptBlob } from "@opscrew/core/testing";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { type DeployPlan, GiteaSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readServerAddresses } from "../shared";
import { withOwnDatabase } from "../snapshot/__fixtures__/own-database";
import { recordApprovedControllerHash } from "../status/controllers";
import { ED25519, freshFacts, OLD_IPV4, RSA, targetOf, testPlan } from "../testing";
import { caught, crashOn, expectGated, trail } from "./__fixtures__/assert";
import {
  abort,
  broken,
  DATA_IPV4,
  expectUntouched,
  finish,
  type LostWorld,
  lostWorld,
  PORTAINER_AT,
  planOf,
  SSH,
  snapshot,
  toPortainer,
} from "./__fixtures__/lost";
import { NEW_IPV4 } from "./__fixtures__/pairs";
import { isServerLostRequest, refuseUnsupportedLost } from "./lost";
import { dataLines, type LostCopy } from "./lost-source";
import { appliesOf, peersOf } from "./network.fakes";
import type { RetargetOptions } from "./types";

const git = findExecutable("git");
const HTTPS = `${OLD_IPV4}:443`;

const isLost = (request: Pick<ApprovalRequest, "kind" | "title">) => isServerLostRequest(request);
/** The old server answers again, as itself. */
const comeBack = (w: LostWorld) => {
  w.ports.set(SSH, "open");
  w.old.back = true;
};

describe.skipIf(!git)("a promoted app whose own server is lost", () => {
  it("moves to a cloud server, and finishes, without one call to the old server", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    const oldKey = w.plan.network?.members.find((m) => m.name === "app")?.publicKey;

    const stop = await w.move(w.lose);
    expect(stop).toMatchObject({ step: "created", done: false });
    expect(stop.next.join(" ")).not.toContain("--abort");
    // The check came first, three times over; then one approval, before anything was created.
    expect(w.asked.filter((each) => each === SSH).length).toBeGreaterThanOrEqual(3);
    const [first] = w.handler.requests;
    expect(first).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expect(first === undefined ? false : isLost(first)).toBe(true);
    expect(first?.details).toContain("db runs on");
    expect(first?.details).toContain("no answer");
    expect(first?.details).toContain("There is no way back once the new side exists");
    expect(w.handler.requests.filter(isLost)).toHaveLength(1);
    // The create plan makes the server and points the records at it, and deletes nothing.
    const applies = w.events.flatMap((e) => (e.type === "apply" ? [e] : []));
    expect(applies).toHaveLength(1);
    expect(applies[0]?.creates.every((address) => address.startsWith("module.server."))).toBe(true);
    expect(applies[0]?.updates).toEqual([
      "module.dns.cloudflare_dns_record.a",
      "module.dns.cloudflare_dns_record.aaaa",
    ]);
    expect(applies[0]?.deletes).toEqual([]);
    expect(w.engine.dnsServer()?.ipv4).toBe(w.newServer.ipv4);
    // The server that stays links to the new app server only.
    const [joined] = appliesOf(w.net, "network", DATA_IPV4);
    const peers = joined === undefined ? [] : peersOf(joined.plan).map((peer) => peer.publicKey);
    const fresh = (await planOf(w)).network?.members.find((m) => m.name === "app")?.publicKey;
    expect(peers).toContain(fresh);
    expect(peers).not.toContain(oldKey);
    // Its deploys stay paused until main holds the new files.
    expect(w.github.runs).toEqual([]);

    await w.merge();
    const moved = await w.move();
    expect(moved).toMatchObject({ step: "switched", done: true });
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect(w.github.secrets.get("OPSCREW_HOST")).toBe(w.newServer.ipv4);
    expect(w.hosts.host(w.newServer.ipv4)).toMatchObject({ app: true, caddy: true });
    // No maintenance window: nothing was stopped, dumped or copied anywhere.
    const steps = trail(w.events).join("\n");
    expect(steps).not.toMatch(/dump|scp|restore|stop app|mark waiting/);
    expect(w.handler.requests.some((r) => r.title.startsWith("Maintenance window"))).toBe(false);
    expect(moved.next.join("\n")).toContain("opscrew rotate db");

    const asks = w.handler.requests.length;
    const done = await finish(w);
    expect(done).toMatchObject({ step: "finished", done: true });
    // Nothing is deleted, so no name is typed.
    expect(w.handler.requests.slice(asks).filter((r) => r.allowDestroy)).toEqual([]);
    expect(w.ownHost.applies).toEqual([]);
    const plan = await planOf(w);
    expect(plan.retarget).toBeUndefined();
    expect(plan.target.provider).toBe("digitalocean");
    expect(plan.network?.members.map((m) => m.name).sort()).toEqual(["app", "data"]);
    const kept = await readServerAddresses(w.paths);
    expect(kept.retarget).toBeUndefined();
    expect(kept.own).toBeUndefined();
    expect(await readFile(w.paths.files.knownHosts, "utf8")).not.toContain(OLD_IPV4);
    const remains = done.next.join("\n");
    expect(remains).toContain("If it is ever switched on again");
    expect(remains).toContain("docker ps -aq");
    expectGated(w.events);
    expect(w.touched).toEqual([]);
  });
});

describe.skipIf(!git)("an app whose own server is lost with its data", () => {
  it("starts empty what the user names, and says so before anything is created", async () => {
    const w = await lostWorld();
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    const asked = w.requests("remote-exec").find(isLost);
    expect(asked?.details).toContain("OpsCrew has no copy to bring back, so all of it is lost");
    expect(asked?.details).toContain("- Db:");
    expect(w.hosts.host(w.newServer.ipv4)).toMatchObject({ app: true, caddy: true, db: "empty" });
    expect((await planOf(w)).retarget).toMatchObject({
      step: "switched",
      empty: ["db"],
      lost: { proof: "silent" },
    });
    expect(await finish(w)).toMatchObject({ done: true });
    expectGated(w.events);
    expect(w.touched).toEqual([]);
  });

  it.each([false, true])(
    "says that its self-hosted Gitea and Headscale are gone too (kept data: %s)",
    (kept) => {
      const deployed = testPlan({ deployed: true });
      const plan = {
        ...deployed,
        gitea: { enabled: true } as DeployPlan["gitea"],
        headscale: { enabled: true } as DeployPlan["headscale"],
        ...(kept ? {} : { services: [] }),
      };
      const lines = dataLines(plan, { empty: kept ? ["db"] : [] }, "");
      expect(lines.join("\n")).toContain("Your self-hosted Gitea was on that server too");
      expect(lines.join("\n")).toContain("Your self-hosted Headscale was on that server too");
    },
  );

  it("goes on with self-hosted Gitea in the plan: no server is left to turn it off on (#791)", async () => {
    const gitea = GiteaSchema.parse({
      enabled: true,
      version: "27.1.0",
      hostname: "git.example.com",
      adminEmail: "admin@example.com",
    });
    const w = await lostWorld({ change: (plan) => ({ ...plan, gitea }) });
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
  });

  it("names the folders no copy holds, whose files are gone for good (#621)", () => {
    const plan = withOwnDatabase(testPlan({ deployed: true, postgres: false }));
    const says =
      'In no copy, as the plan says (storage.volumes[].snapshot: "none"), so its files are lost for good and it starts empty: scratch.';
    expect(dataLines(plan, { empty: ["app"] }, "")).toContain(says);
    const copy: LostCopy = {
      id: "20261226T100000Z",
      taken: "2026-12-26T10:00:00Z",
      version: "",
      sha256: "a".repeat(64),
      record: {} as LostCopy["record"],
      parts: [{ owner: "app", parts: [] }],
      relogins: [],
      bytes: 1,
      notes: [],
    };
    expect(dataLines(plan, { empty: [], copy }, "")).toContain(says);
    const live = withOwnDatabase(plan, { scratch: "live" });
    expect(dataLines(live, { empty: ["app"] }, "").join("\n")).not.toContain("In no copy");
  });

  it("names each part it has no source for, and changes nothing", async () => {
    const w = await lostWorld();
    const before = await snapshot(w);
    const error = await caught(w.move({ ...w.lose, empty: [] }));
    expect(error.message).toContain("The lost server held db");
    expect(error.hint).toContain("--server-lost app --empty db");
    expect(error.hint).toContain("backup or a snapshot of the whole server");
    expect(w.handler.requests).toEqual([]);
    await expectUntouched(w, before);

    // A terminal asks for each name; leaving one out refuses the same way.
    const named: string[] = [];
    const nameEmpty = async ({ owner }: { owner: string }) => {
      named.push(owner);
      return false;
    };
    await caught(w.move({ ...w.lose, empty: [], nameEmpty }));
    expect(named).toEqual(["db"]);
    const wrong = await caught(w.move({ ...w.lose, empty: ["db", "cache"] }));
    expect(wrong.message).toContain("--empty cache: the lost server held nothing of that name");
    await expectUntouched(w, before);
  });

  it("changes nothing without the first approval, which names how to give it", async () => {
    const w = await lostWorld();
    const before = await snapshot(w);
    w.handler.answer = () => false;
    const error = await caught(w.move(w.lose));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(w.handler.requests).toHaveLength(1);
    await expectUntouched(w, before);
  });

  it("stops by name on a value this computer lacks, before it asks the server", async () => {
    const w = await lostWorld();
    await rm(join(w.paths.projectHomeDir, "generated_values.json"));
    await rm(join(w.root, "production.env"));
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("STRIPE_SECRET_KEY");
    expect(error.hint).toContain("opscrew secrets restore");
    expect(w.asked).toEqual([]);
    await expectUntouched(w, before);
  });

  it("stops at an encrypted values file, before it asks the server (116)", async () => {
    const w = await lostWorld();
    await writeFile(join(w.root, "production.env"), gitCryptBlob());
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("production.env is encrypted with git-crypt");
    expect(error.hint).toContain("git-crypt unlock");
    expect(w.asked).toEqual([]);
    await expectUntouched(w, before);
  });

  it("shows the new address for the user's own DNS as soon as the server exists", async () => {
    const w = await lostWorld({ dns: "other" });
    w.handler.answer = (request) => !request.title.startsWith("Switch shop");
    await expect(w.settle()).rejects.toThrow("The switch was not approved");
    const said = w.reporter.text();
    const shown = said.indexOf("Change these DNS records at your DNS provider");
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(said.indexOf("Running the deploy workflow"));
    expect(said).toContain(w.newServer.ipv4);
    w.handler.answer = () => true;
    w.manual.ip = w.newServer.ipv4;
    expect(await w.settle({})).toMatchObject({ step: "switched", done: true });
    expect(await finish(w)).toMatchObject({ done: true });
    expect(w.touched).toEqual([]);
  });
});

describe.skipIf(!git)("a server that may still be there is never called lost", () => {
  it.each<{ what: string; put: (w: LostWorld) => void; says: string; hint: string }>([
    {
      what: "SSH answers with the recorded host key, whether or not a login would work",
      put: (w) => w.ports.set(SSH, "open"),
      says: "Your old server is not lost. It answers over SSH with the host key",
      hint: "without --server-lost",
    },
    {
      what: "the app answers with its certificate",
      put: (w) => w.webs.set(HTTPS, { kind: "answered", status: 502, certified: true }),
      says: "still answers at the old server's own address (port 443)",
      hint: "without --server-lost",
    },
    {
      what: "the app's health path answers",
      put: (w) => w.webs.set(`${OLD_IPV4}:80`, { kind: "answered", status: 200 }),
      says: "still answers at the old server's own address (port 80)",
      hint: "without --server-lost",
    },
    {
      what: "something refuses SSH connections",
      put: (w) => w.ports.set(SSH, "refused"),
      says: "can't tell whether your old server is lost",
      hint: "switch it off in your provider's console",
    },
    {
      what: "this computer's network lets no SSH out",
      put: (w) => w.ports.set("github.com:22", "silent"),
      says: "the silence may be this computer's network",
      hint: "port 22",
    },
  ])("refuses when $what", async ({ put, says, hint }) => {
    const w = await lostWorld();
    put(w);
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(says);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain(hint);
    expect(w.handler.requests).toEqual([]);
    await expectUntouched(w, before);
  });

  it("goes on when another machine has the address now", async () => {
    const w = await lostWorld();
    w.ports.set(SSH, "open");
    w.keys.at = [{ type: "ssh-ed25519", key: ED25519.replace(/.{8}$/, "AAAAAAAA") }];
    w.webs.set(`${OLD_IPV4}:80`, { kind: "answered", status: 404 });
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(w.requests("remote-exec").find(isLost)?.details).toContain("another machine answers");
    expect(await finish(w)).toMatchObject({ done: true });
    expect(w.touched).toEqual([]);
  });

  it("can't compare a host key of another kind, so it refuses", async () => {
    const w = await lostWorld();
    w.ports.set(SSH, "open");
    w.keys.at = [{ type: "ssh-rsa", key: RSA }];
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("could not read a host key it can compare");
    expect(w.handler.requests).toEqual([]);
  });

  it("asks again right before it creates the server, after the plan's approval", async () => {
    const w = await lostWorld();
    w.handler.answer = (request) => {
      if (request.kind === "iac-apply") w.ports.set(SSH, "open");
      return true;
    };
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("Your old server is not lost");
    expect(error.message).toContain("Nothing was created.");
    expect(error.hint).toContain("--abort");
    expect(w.engine.applied).toEqual([]);

    // The way on it names works: the app is back where it was.
    w.handler.answer = () => true;
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect((await planOf(w)).target).toEqual(w.plan.target);
  });
});

describe.skipIf(!git)("one more run after each place the move can break off", () => {
  it("at the start: nothing is recorded, and it starts over", async () => {
    const w = await lostWorld();
    const before = await snapshot(w);
    crashOn(w, "retarget server lost");
    await broken(w, w.lose);
    await expectUntouched(w, before);
    expect(await w.settle()).toMatchObject({ done: true });
    expect(w.handler.requests.filter(isLost)).toHaveLength(2);
    expect(w.touched).toEqual([]);
  });

  it("the create plan was not approved: it is shown again, after the check", async () => {
    const w = await lostWorld();
    w.handler.answer = (request) => request.kind !== "iac-apply";
    await broken(w, w.lose);
    expect(w.engine.applied).toEqual([]);
    w.handler.answer = () => true;
    const asked = w.asked.length;
    expect(await w.settle({})).toMatchObject({ done: true });
    expect(w.asked.length).toBeGreaterThan(asked);
    // The first approval is given once.
    expect(w.handler.requests.filter(isLost)).toHaveLength(1);
    expect(w.touched).toEqual([]);
  });

  it("the apply failed part way: a new plan for the rest, by its own hash, and no abort", async () => {
    const w = await lostWorld();
    w.engine.failApply = () => {
      w.engine.failApply = undefined;
      // The provider made the server before the apply stopped.
      w.engine.state.servers.server = {
        ...w.newServer,
        provider: "digitalocean",
        protected: false,
      };
      w.engine.state.serial++;
      return "Error: rate limit exceeded";
    };
    await broken(w, w.lose);
    const error = await caught(abort(w));
    expect(error.message).toContain("Your old server is gone");
    expect(error.hint).toContain("--finish");
    expect(await w.settle({})).toMatchObject({ done: true });
    const plans = w.requests("iac-apply").map((request) => request.planHash);
    expect(new Set(plans).size).toBe(plans.length);
    expectGated(w.events);
    expect(w.touched).toEqual([]);
  });

  it("the network's plan failed on a server that stays: it is applied again", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    const apply = w.net.adapter.apply;
    w.net.adapter.apply = async (remote, ...rest) => {
      if (remote.host !== DATA_IPV4) return apply(remote, ...rest);
      w.net.adapter.apply = apply;
      throw new Error("connection reset");
    };
    expect(await broken(w, w.lose)).toContain("connection reset");
    expect(appliesOf(w.net, "network", DATA_IPV4)).toEqual([]);
    expect(await w.settle({})).toMatchObject({ done: true });
    // The same plan each time (the fake server doesn't remember its peers between runs).
    const applied = appliesOf(w.net, "network", DATA_IPV4);
    expect(new Set(applied.map((each) => each.options.approvedHash)).size).toBe(1);
    expect(w.touched).toEqual([]);
  });

  it("the pull request is not merged: it says so again, and creates nothing twice", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    await w.move(w.lose);
    const applied = w.engine.applied.length;
    const again = await w.move();
    expect(again).toMatchObject({ step: "created", done: false });
    expect(again.next.join(" ")).toMatch(/[Mm]erge/);
    expect(w.engine.applied).toHaveLength(applied);
    expect(w.github.runs).toEqual([]);
    expect(w.touched).toEqual([]);
  });

  it("the deploy failed: the app is offline until the next run deploys again", async () => {
    const w = await lostWorld();
    w.github.conclusion = "failure";
    let said = "";
    const deploy = async (options: RetargetOptions) => {
      const result = await w.move(options).catch((error: Error & { hint?: string }) => {
        said = `${error.message} ${error.hint ?? ""}`;
      });
      if (result !== undefined) await w.merge();
    };
    await deploy(w.lose);
    if (said === "") await deploy({});
    expect(said).toContain("Your app stays offline until this deploy succeeds");
    expect(said).not.toContain("--abort");
    const runs = w.github.runs.length;
    w.github.conclusion = "success";
    expect(await w.settle({})).toMatchObject({ done: true });
    expect(w.github.runs.length).toBe(runs + 1);
    expect(w.touched).toEqual([]);
  });

  it("the app did not answer at its address: the next run checks again", async () => {
    const w = await lostWorld();
    const { fetch } = w.deps;
    const down = { yes: true };
    w.deps.fetch = async (input, init) =>
      down.yes && w.engine.dnsServer()?.ipv4 === w.newServer.ipv4
        ? new Response("bad gateway", { status: 502 })
        : fetch(input, init);
    await expect(w.settle()).rejects.toThrow("does not serve the app yet");
    expect((await planOf(w)).retarget?.step).toBe("switched");
    const early = await caught(finish(w));
    expect(early.message).toContain("does not serve the app yet");
    const back = await caught(abort(w));
    expect(back.message).toContain("Your old server is gone");
    down.yes = false;
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(await finish(w)).toMatchObject({ done: true });
    expect(w.touched).toEqual([]);
  });
});

describe.skipIf(!git)("going back, and an old server that comes back", () => {
  it("undoes the move until the new server exists, and not after", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    crashOn(w, "retarget renamed");
    await broken(w, w.lose);
    const undone = await abort(w);
    expect(undone).toMatchObject({ step: "aborted", done: true });
    expect(undone.next.join(" ")).toContain("--server-lost app");
    const plan = await planOf(w);
    expect(plan.retarget).toBeUndefined();
    expect(plan.target).toEqual(w.plan.target);
    expect(plan.network).toEqual(w.plan.network);
    expect((await readServerAddresses(w.paths)).own?.host).toBe(OLD_IPV4);
    expect(w.engine.applied).toEqual([]);

    await w.move(w.lose);
    expect(w.engine.state.servers.server).toBeDefined();
    const applied = w.engine.applied.length;
    const error = await caught(abort(w));
    expect(error.message).toContain("Your old server is gone");
    expect(error.hint).toContain("move again if you want another place");
    expect(w.engine.applied).toHaveLength(applied);
    await w.merge();
    expect(await w.settle({})).toMatchObject({ done: true });
    expect(w.touched).toEqual([]);
  });

  it("undoes a move to a Portainer whose app is not there yet: the secrets name the lost server again", async () => {
    const w = await lostWorld();
    const portainer = await toPortainer(w);
    crashOn(w, "point deploy secrets");
    const stopped = await broken(w, portainer);
    expect(stopped).toContain("interrupted");
    expect((await planOf(w)).retarget?.step).toBe("created");
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect(w.github.secrets.get("OPSCREW_HOST")).toBe(OLD_IPV4);
    expect((await planOf(w)).target).toEqual(w.plan.target);
    expect(w.github.runs).toEqual([]);
    expect(w.touched).toEqual([]);
  });

  it.each([true, false])(
    "at a Portainer, says that the lost server may have gone back from the version it starts (crash-loop rollback: %s)",
    async (goesBack) => {
      const w = await lostWorld();
      // The plan has it no more, as a Portainer takes none, but no provision removed it since.
      if (goesBack) await recordApprovedControllerHash(w.paths, "crash-loop", "f".repeat(64));
      const portainer = await toPortainer(w);
      w.handler.answer = () => false;
      await broken(w, portainer);
      const details = w.handler.requests.find(isLost)?.details ?? "";
      // The app follows a branch, but nothing builds it there: a version on record starts.
      expect(details).toContain(`sha256:${"a".repeat(64)}`);
      expect(details.includes("may have gone back from that version by itself")).toBe(goesBack);
    },
  );

  it("stops when the old server answers before anything exists on the new side", async () => {
    const w = await lostWorld();
    crashOn(w, "retarget renamed");
    await broken(w, w.lose);
    comeBack(w);
    const error = await caught(w.move());
    expect(error.message).toContain("Your old server is not lost");
    expect(error.hint).toContain("--abort");
    expect(w.engine.applied).toEqual([]);
  });

  it("goes on when it answers later, and stops the old copy only with its own approval", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    await w.move(w.lose);
    comeBack(w);
    const scripts: string[] = [];
    w.hosts.fail = (host, op) => {
      if (host !== OLD_IPV4 || !op.startsWith("set -eu")) return undefined;
      scripts.push(op);
      return { exitCode: 0, stdout: "runs\nscheduled\n", stderr: "" };
    };
    const stops = () =>
      w.handler.requests.filter((r) => r.title.includes("which answers again") && !isLost(r));
    w.handler.answer = (request) => !request.title.includes("which answers again");
    expect(await w.move()).toMatchObject({ step: "created" });
    expect(stops()).toHaveLength(1);
    expect(scripts).toHaveLength(1);
    expect(w.reporter.text()).toContain("Your old server answers again");
    expect(w.reporter.text()).toContain("OpsCrew stopped nothing there");

    w.handler.answer = () => true;
    await w.merge();
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(stops()).toHaveLength(2);
    const stop = scripts.at(-1) ?? "";
    expect(stop).toContain("docker stop");
    expect(stop).not.toMatch(/docker (?:rm|volume)|rm -/);
    // What was approved is what ran.
    expect(stops().at(-1)?.details).toContain("docker stop -t 120 $ids");
    const sh = findExecutable("sh");
    if (sh !== undefined) {
      const dir = await mkdtemp(join(tmpdir(), "opscrew-lost-"));
      for (const [index, script] of scripts.entries()) {
        await writeFile(join(dir, `${index}.sh`), script);
        const checked = await new NodeCommandRunner().run(sh, ["-n", join(dir, `${index}.sh`)]);
        expect(checked).toMatchObject({ exitCode: 0, stderr: "" });
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes the app from a server that answers at --finish only after its typed name", async () => {
    const w = await lostWorld();
    await w.settle();
    comeBack(w);
    const kept = await caught(finish(w, async () => false));
    expect(kept.code).toBe("APPROVAL_REFUSED");
    expect(w.ownHost.applies).toEqual([]);
    expect(w.reporter.text()).toContain("copy what you need before you type shop");
    expect((await planOf(w)).retarget?.step).toBe("switched");

    expect(await finish(w, async () => true)).toMatchObject({ done: true });
    expect(w.ownHost.applies.map(({ plan }) => plan.purpose)).toEqual(["teardown"]);
  });

  it("names the way out at --finish when that server answers and refuses the login", async () => {
    const w = await lostWorld();
    await w.settle();
    comeBack(w);
    w.ownHost.inspect = async () => {
      throw new OpsCrewError("COMMAND_FAILED", "Permission denied (publickey).");
    };
    const error = await caught(finish(w, async () => true));
    expect(error.message).toContain("Permission denied");
    expect(error.hint).toContain("switch that server off");
    expect(error.hint).toContain("`opscrew retarget --finish`");
    expect(error.hint).not.toContain("--server-lost");
    // Off again, it is forgotten.
    w.old.back = false;
    w.ports.delete(SSH);
    expect(await finish(w)).toMatchObject({ step: "finished", done: true });
  });

  it("never takes the new server for the old one once the user's own DNS leads to it", async () => {
    const w = await lostWorld({ dns: "other" });
    crashOn(w, "point deploy secrets");
    await broken(w, w.lose);
    expect((await planOf(w)).retarget?.step).toBe("created");
    // The user changed the records when OpsCrew showed the address, and the app answers there.
    w.manual.ip = w.newServer.ipv4;
    Object.assign(w.hosts.host(w.newServer.ipv4), { app: true, caddy: true });
    await w.move();
    expect(w.reporter.text()).not.toContain("answers again");
    expect(w.touched).toEqual([]);
  });

  it("finishes and removes nothing when it can't tell whether the server is gone", async () => {
    const w = await lostWorld();
    await w.settle();
    w.ports.set(SSH, "refused");
    const done = await finish(w);
    expect(done).toMatchObject({ step: "finished", done: true });
    expect(w.reporter.text()).toContain("can't tell whether your old server is still gone");
    expect(done.next.join("\n")).toContain("If it is ever switched on again");
    expect(w.ownHost.applies).toEqual([]);
    expect(w.touched).toEqual([]);
  });
});

describe.skipIf(!git)("a lost Portainer, and a new server of the user's own", () => {
  const PORTAINER = `${PORTAINER_AT.hostname}:${PORTAINER_AT.port}`;

  it("moves an app off a Portainer that is silent, and off one that lost the environment", async () => {
    const silent = await lostWorld({ from: "portainer" });
    expect(await silent.settle()).toMatchObject({ step: "switched", done: true });
    expect((await planOf(silent)).retarget?.lost).toMatchObject({ proof: "silent" });
    const done = await finish(silent);
    expect(done).toMatchObject({ done: true });
    expect(done.next.join("\n")).toContain("In Portainer, delete the stack opscrew-shop");
    expect(silent.touched).toEqual([]);

    const removed = await lostWorld({ from: "portainer" });
    removed.ports.set(PORTAINER, "open");
    removed.environments.ids = [1];
    expect(await removed.settle()).toMatchObject({ step: "switched", done: true });
    expect((await planOf(removed)).retarget?.lost).toMatchObject({ proof: "deleted" });
    expect(removed.touched).toEqual([]);
  });

  it("refuses while Portainer still lists the environment", async () => {
    const w = await lostWorld({ from: "portainer" });
    w.ports.set(PORTAINER, "open");
    w.environments.ids = [1, 3];
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("still lists the environment local");
    expect(error.hint).toContain("remove the environment in Portainer");
    expect(w.handler.requests).toEqual([]);
    await expectUntouched(w, before);
  });

  it("moves to another server of the user's own, whose records change with their own approval", async () => {
    const w = await lostWorld();
    w.ownHost.facts = freshFacts();
    const start: RetargetOptions = {
      ...w.lose,
      to: "own",
      ownServer: {
        host: NEW_IPV4,
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
        serve: "dns-only",
      },
    };
    expect(await w.settle(start)).toMatchObject({ step: "switched", done: true });
    expect(w.requests("host-apply").length).toBeGreaterThan(0);
    expect(w.engine.dnsServer()?.ipv4).toBe(NEW_IPV4);
    expectGated(w.events);
    expect(await finish(w)).toMatchObject({ done: true });
    expect((await readServerAddresses(w.paths)).own?.host).toBe(NEW_IPV4);
    expect(w.touched).toEqual([]);
  });
});

describe("what this version can't replace", () => {
  /** The app's plan on its own server, with `change` (combinations the rules look at one by one). */
  const base = async () => (await lostWorld()).plan;
  const refusal = (plan: DeployPlan, name = "app") => {
    try {
      refuseUnsupportedLost(plan, name, " --env staging");
    } catch (error) {
      return error as Error & { hint?: string };
    }
    return undefined;
  };

  it.skipIf(!git)("refuses each with a way on that needs nothing of the lost server", async () => {
    const plan = await base();
    expect(refusal(plan)).toBeUndefined();
    const own = plan.target as Extract<DeployPlan["target"], { provider: "own" }>;
    const promoted = (await lostWorld({ db: "promoted" })).plan;
    expect(refusal(promoted)).toBeUndefined();
    const { fencedAt: _none, ...standby } = promoted.deployment.replicas?.db ?? { server: "app" };
    const cases: [string, unknown, string, string][] = [
      [
        "a server of the user's kind that OpsCrew set up",
        { ...plan, target: { ...own, created: { provider: "netcup" } } },
        "OpsCrew set the server of shop up for you",
        "opscrew env add",
      ],
      [
        "an app beside another on a created server",
        { ...plan, target: { ...own, shares: { app: "blog", provider: "hetzner" } } },
        "for blog, which shop shares it with",
        "opscrew env add",
      ],
      [
        "a load balancer of the provider that isn't made yet",
        {
          ...plan,
          target: targetOf("hetzner"),
          scaling: { loadBalancer: { kind: "provider" } },
        },
        "which isn't made yet",
        "Take `scaling.loadBalancer` out of opscrew/plan.yaml",
      ],
      [
        "a load balancer the plan turns off while it serves",
        {
          ...plan,
          target: targetOf("hetzner"),
          deployment: {
            ...plan.deployment,
            loadBalancer: { id: "lb-42", stage: "active", serverPrivateIps: {} },
          },
        },
        "turns off the load balancer of shop",
        "Put `scaling.loadBalancer` back",
      ],
      [
        "a database moved to a newer PostgreSQL",
        { ...plan, deployment: { ...plan.deployment, postgresDataGenerations: { db: 2 } } },
        "PostgreSQL was moved to a newer version",
        "restore <id> --from offsite --key-file <file> --only db --env staging",
      ],
      [
        "a server at home",
        { ...plan, target: { ...own, home: { ipv4: true } } },
        "on a server at home",
        "another server's address in `opscrew interview --env staging`",
      ],
      [
        "a tunnel",
        { ...plan, target: { ...own, access: "tunnel" } },
        "Cloudflare Tunnel",
        "another server's address in `opscrew interview --env staging`",
      ],
      [
        "servers without public SSH",
        { ...promoted, network: { ...promoted.network, publicSsh: false } },
        "Public SSH is closed",
        "ufw allow 22/tcp",
      ],
      [
        "a standby that has not taken over",
        {
          ...plan,
          services: plan.services.map((s) => ({ ...s, replica: { server: "data" } })),
        },
        "has not taken over yet",
        "opscrew db promote db --env staging",
      ],
      [
        "a standby on the lost server",
        {
          ...promoted,
          deployment: { ...promoted.deployment, replicas: { db: standby } },
        },
        "The standby of db was on the lost server",
        "Take `replica` out of db",
      ],
    ];
    for (const [what, changed, says, hint] of cases) {
      const error = refusal(changed as DeployPlan);
      expect(error?.message, what).toContain(says);
      expect(error?.message, what).toContain("Nothing was changed.");
      expect(error?.hint, what).toContain(hint);
    }
    const name = refusal(plan, "data");
    expect(name?.message).toContain("can only replace the app's own server so far");
    expect(name?.hint).toContain("opscrew db promote");
  });

  it.skipIf(!git)("refuses before it asks anyone, and a move that didn't start lost", async () => {
    const w = await lostWorld();
    const before = await snapshot(w);
    await caught(w.move({ ...w.lose, serverLost: "data" }));
    expect(w.asked).toEqual([]);
    await expectUntouched(w, before);
  });
});
