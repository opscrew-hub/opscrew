/**
 * A move of an app behind a third-party edge, or with its records at one (#607): the edge's origin
 * (or the records) switches to the new server through a plan approved by its hash, and the move
 * says the edge serves from there only with a proof.
 */
import { readFile, writeFile } from "node:fs/promises";
import { findExecutable } from "@opscrew/core";
import { DEPLOY_SECRETS } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readServerAddresses, updateServerAddresses, writePlan } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  ACME_TOKEN,
  DOMAIN,
  EDGE_KEY,
  EDGE_ORIGIN_TOKEN,
  type MoveHarness,
  type MoveHarnessOptions,
  moveHarness,
  OLD_IPV4,
} from "../testing";
import {
  caught,
  crashOn,
  drive,
  everythingPrinted,
  expectGated,
  moveOnDisk,
  run,
  trail,
} from "./__fixtures__/assert";
import { finish as finishLost, type LostWorld, lostWorld } from "./__fixtures__/lost";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";

const zone = "example.com";
const behind = (edge: "bunny" | "gcore" | "fastly", provider: string): DeployPlan["dns"] =>
  ({
    provider,
    ...(provider === edge ? {} : { edge }),
    domain: DOMAIN,
    zone,
    proxied: true,
    www: false,
  }) as DeployPlan["dns"];

const BUNNY = behind("bunny", "bunny");
const GCORE = behind("gcore", "none");
const FASTLY = behind("fastly", "dnssrv");
const RECORDS = { ...behind("bunny", "bunny"), proxied: false };

const harness = (edgeDns: DeployPlan["dns"], options: MoveHarnessOptions = {}) =>
  moveHarness({ edgeDns, ...options });

const abortMove = (h: MoveHarness) =>
  abortRetarget(h.deps, { services: h.services, confirm: h.confirm });

/** What the local record says of the server the edge sends visitors to. */
const origin = async (h: MoveHarness) =>
  (await readServerAddresses(h.paths)).retarget?.edgeOrigin?.at;

/** The place in the trail of the first entry `line` says. */
const at = (h: MoveHarness, line: string) => trail(h.events).indexOf(line);

/** The infrastructure plans that sent visitors elsewhere, in order. */
const switches = (h: MoveHarness) =>
  h.events.flatMap((e) =>
    e.type === "apply" && e.updates.some((address) => address.startsWith("module.edge."))
      ? [e.updates]
      : [],
  );

describe.skipIf(!findExecutable("git"))("opscrew retarget behind a third-party edge (#607)", () => {
  for (const [name, dns] of [
    ["Bunny.net", BUNNY],
    ["Gcore", GCORE],
  ] as const) {
    it(`switches ${name}'s origin after the new server answered as ${name} asks it`, async () => {
      const h = await harness(dns);
      const result = await run(h, { to: "digitalocean" });
      expect(result).toMatchObject({ step: "switched", done: true });
      const fresh = h.newServer.ipv4;
      expect(h.edgeLeadsTo()).toBe(fresh);
      expect(switches(h)).toHaveLength(1);
      expectGated(h.events);

      // The proxy there runs for the check alone: no visitor writes there before the switch.
      const switched = trail(h.events).lastIndexOf("apply updates=1");
      const checked = at(h, `${fresh} origin with the header?`);
      const stopped = trail(h.events).lastIndexOf(`${fresh} stop caddy`);
      const started = trail(h.events).lastIndexOf(`${fresh} start caddy`);
      expect(checked).toBeGreaterThan(0);
      expect(stopped).toBeGreaterThan(checked);
      expect(switched).toBeGreaterThan(stopped);
      expect(started).toBeGreaterThan(switched);

      // The proof: the request it sent through the domain is in the new server's own log.
      expect(h.hosts.host(fresh).seen?.at(-1)).toMatch(/^opscrew-move-[0-9a-f]{24}$/);
      expect(h.reporter.text()).toContain(`${name} serves ${DOMAIN} from the new Droplet`);
      expect(await origin(h)).toBe("new");
      // The names stay at the edge, so nothing waits for them.
      expect(h.events.some((e) => e.type === "resolve")).toBe(false);

      expect(h.github.secrets.get(DEPLOY_SECRETS.edgeOriginToken)).toBe(EDGE_ORIGIN_TOKEN);
      for (const secret of [EDGE_ORIGIN_TOKEN, EDGE_KEY, ACME_TOKEN]) {
        expect(everythingPrinted(h)).not.toContain(secret);
        expect(JSON.stringify(h.events)).not.toContain(secret);
      }
    });
  }

  it("gets the new server its certificate through the domain's DNS before the app's deploy", async () => {
    const h = await harness(BUNNY);
    await run(h, { to: "digitalocean" });
    const [applied] = h.certificateHost.applies;
    expect(applied?.plan.steps.map(({ id }) => id)).toContain("dnssrv-acme-tls");
    const asked = h.events.findIndex((e) => e.type === "approval" && e.kind === "host-apply");
    const deployed = h.events.findIndex((e) => e.type === "dispatch");
    expect(asked).toBeGreaterThan(0);
    expect(deployed).toBeGreaterThan(asked);

    const gcore = await harness(GCORE);
    await run(gcore, { to: "digitalocean" });
    expect(gcore.certificateHost.applies).toEqual([]);
  });

  it("says before the certificate's plan which address a limited Bunny.net key must allow", async () => {
    const h = await harness(BUNNY);
    // What the terminal had shown when each approval was asked.
    const shown: { kind: string; text: string }[] = [];
    const request = h.deps.approvals.request.bind(h.deps.approvals);
    h.deps.approvals.request = async (asked) => {
      shown.push({ kind: asked.kind, text: h.reporter.text() });
      return request(asked);
    };
    await run(h, { to: "digitalocean" });
    const fresh = h.newServer.ipv4;
    const text = shown.find(({ kind }) => kind === "host-apply")?.text ?? "";
    expect(text).toContain("Allowed IPs");
    expect(text).toContain(fresh);
    expect(text).toContain("OPSCREW_BUNNY_ACME_KEY");
    expect(text).toContain("Keep the old key until");
    expect(text).toContain("`opscrew retarget --abort`");
    expect(text).toContain("delete the new key");
    // The terminal alone has the address.
    expect(JSON.stringify(h.audit.entries)).not.toContain(fresh);
    expect(h.handler.requests.map(({ details }) => details).join("\n")).not.toContain(fresh);
    expect(await readFile(h.paths.files.plan, "utf8")).not.toContain(fresh);
  });

  it("says nothing of addresses for a token that can't be limited to them", async () => {
    const h = await harness(behind("bunny", "gcore"));
    h.deps.env.OPSCREW_GCORE_ACME_TOKEN = `4321$${"k7".repeat(16)}`;
    h.deps.env.GCORE_PERMANENT_API_TOKEN = EDGE_KEY;
    await run(h, { to: "digitalocean" });
    expect(h.certificateHost.applies).toHaveLength(1);
    expect(h.reporter.text()).not.toContain("Keep the old key");
  });

  describe("a switch's plan that would change more than where visitors go", () => {
    interface Detail {
      address: string;
      type: string;
      change: { actions: string[]; before: unknown; after: Record<string, unknown> };
    }
    /** Has the switch's plan, and no other, changed by `change`. */
    const tampered = async (
      dns: DeployPlan["dns"],
      change: (details: Detail[], changes: { address: string }[]) => void,
    ) => {
      const h = await harness(dns);
      h.engine.tamper = (effect) => {
        if (effect.edgeTo === undefined) return;
        change(
          (effect.planJson as { resource_changes: Detail[] }).resource_changes,
          effect.changes,
        );
      };
      const error = await caught(run(h, { to: "digitalocean" }));
      expect(error.message).toContain("Nothing was changed");
      expect(error.hint).toContain("`opscrew drift`");
      expect(error.hint).toContain("`opscrew provision`");
      expect(switches(h)).toEqual([]);
      expect(h.edgeLeadsTo()).toBe(OLD_IPV4);
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      expect(trail(h.events)).not.toContain(`${OLD_IPV4} stop app`);
      return error;
    };
    const originOf = (details: Detail[]) => {
      const found = details.find(({ address }) => address.startsWith("module.edge."));
      if (found === undefined) throw new Error("no origin in the plan");
      return found.change.after;
    };

    it("stops when another resource of the edge changes too", async () => {
      const [type, name] = ["bunnynet_pullzone_edgerule", "block_probes"];
      const address = `module.edge.${type}.${name}[0]`;
      const error = await tampered(BUNNY, (details, changes) => {
        changes.push({ address, type, name, provider: "bunny", action: "update" } as never);
        details.push({
          address,
          type,
          change: { actions: ["update"], before: { enabled: true }, after: { enabled: false } },
        });
      });
      expect(error.message).toContain(`update ${address}`);
    });

    it("stops when a DNS record changes behind the edge", async () => {
      const [type, name] = ["bunnynet_dns_record", "pullzone"];
      const address = `module.edge.${type}.${name}[0]`;
      const error = await tampered(BUNNY, (_details, changes) => {
        changes.push({ address, type, name, provider: "bunny", action: "update" } as never);
      });
      expect(error.message).toContain(`update ${address}`);
    });

    it.each([
      ["Bunny.net", BUNNY, "bunnynet_pullzone"],
      ["Gcore", GCORE, "gcore_cdn_origingroup"],
    ] as const)(
      "stops when another setting of %s's origin changes too",
      async (_name, dns, type) => {
        const setting = type === "bunnynet_pullzone" ? "cache_enabled" : "use_next";
        const outside = await tampered(dns, (details) => {
          const after = originOf(details);
          after[setting] = after[setting] !== true;
        });
        expect(outside.message).toContain(`update module.edge.${type}.this[0] (${setting})`);

        const inside = await tampered(dns, (details) => {
          const { origin: block } = originOf(details);
          const one = (Array.isArray(block) ? block[0] : block) as Record<string, unknown>;
          one[type === "bunnynet_pullzone" ? "verify_ssl" : "enabled"] = false;
        });
        expect(inside.message).toContain(`update module.edge.${type}.this[0] (origin)`);
      },
    );

    it("stops when a record's other settings change with its address", async () => {
      const error = await tampered(RECORDS, (details) => {
        originOf(details).ttl = 60;
      });
      expect(error.message).toContain("update module.edge.bunnynet_dns_record.a[0] (ttl)");
    });

    it("stops when the plan doesn't say what changes", async () => {
      const error = await tampered(BUNNY, (details) => {
        details.length = 0;
      });
      expect(error.message).toContain("could not tell which settings change");
    });
  });

  it("needs the certificate's token before anything is changed", async () => {
    const h = await harness(BUNNY);
    delete h.deps.env.OPSCREW_BUNNY_ACME_KEY;
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("OPSCREW_BUNNY_ACME_KEY");
    expect(await moveOnDisk(h)).toBeUndefined();
    expect(h.engine.applied).toEqual([]);
  });

  it("switches Fastly's origin through its API, under a plan of its own", async () => {
    const h = await harness(FASTLY);
    const result = await run(h, { to: "digitalocean" });
    expect(result).toMatchObject({ step: "switched", done: true });
    expect(h.edgeApi.calls).toEqual([`backend ${h.newServer.ipv4}`]);
    expect(switches(h)).toEqual([]);
    const asked = h.handler.requests.find(({ title }) => title.includes("Fastly"));
    expect(asked).toMatchObject({ kind: "iac-apply" });
    expect(asked?.title).toContain("the new Droplet");
    expect(asked?.details).not.toContain(h.newServer.ipv4);
    expect(await origin(h)).toBe("new");
  });

  it("shows a script every plan before the app stops, and Fastly's hash with it", async () => {
    const h = await harness(FASTLY, { interactive: false });
    await drive(h, { to: "digitalocean" });
    h.cli.approve = undefined;
    h.cli.allowDowntime = undefined;
    const before = h.events.length;
    const shown = await run(h, {});
    expect(shown.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(shown.next.join(" ")).toContain("--allow-downtime");
    expect(trail(h.events.slice(before))).not.toContain(`${OLD_IPV4} stop app`);
    expect(h.edgeApi.calls).toEqual([]);

    const done = await drive(h, { allowDowntime: true });
    expect(done).toMatchObject({ step: "switched", done: true });
    expect(h.edgeApi.calls).toEqual([`backend ${h.newServer.ipv4}`]);
  });

  it("does not switch when the new server refuses what the edge sends, and the old app serves again", async () => {
    const h = await harness(GCORE);
    h.hosts.edgeProof = { header: "another", selfSigned: true };
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("Gcore");
    expect(error.message).toContain("runs again");
    expect(switches(h)).toEqual([]);
    expect(h.edgeLeadsTo()).toBe(OLD_IPV4);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect(h.hosts.host(h.newServer.ipv4).caddy).toBe(false);
    expect((await moveOnDisk(h))?.step).toBe("deployed");
    expect(await origin(h)).toBeUndefined();
    expect(error.message).not.toContain("may already");
  });

  it("does not switch when the new server takes requests without the edge's header", async () => {
    const h = await harness(GCORE);
    h.hosts.edgeProof = { selfSigned: true };
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("without");
    expect(switches(h)).toEqual([]);
  });

  it("does not switch to a server that takes requests without Fastly's client certificate", async () => {
    const h = await harness(FASTLY);
    h.hosts.edgeProof = {};
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("without Fastly's client certificate");
    expect(h.edgeApi.calls).toEqual([]);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
  });

  it("does not switch to a server whose TLS doesn't work, which is no refusal", async () => {
    const h = await harness(FASTLY);
    h.hosts.edgeProof = { noTls: true };
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("TLS");
    expect(h.edgeApi.calls).toEqual([]);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
  });

  it("goes on after Fastly's lost answer without opening the new server before the switch is known", async () => {
    const h = await harness(FASTLY);
    h.edgeApi.loseAnswer = true;
    await caught(run(h, { to: "digitalocean" }));
    const fresh = h.newServer.ipv4;
    expect(h.edgeLeadsTo()).toBe(fresh);
    expect(await origin(h)).toBe("switching");
    expect((await moveOnDisk(h))?.step).toBe("deployed");

    h.edgeApi.loseAnswer = false;
    const before = h.events.length;
    expect(await run(h, {})).toMatchObject({ step: "switched", done: true });
    const later = trail(h.events.slice(before));
    // Visitors reach the new server already: its proxy starts once, on the data copied last.
    expect(later.filter((line) => line === `${fresh} start caddy`)).toHaveLength(1);
    expect(later).not.toContain(`${fresh} origin?`);
    expect(h.edgeApi.calls).toHaveLength(1);
  });

  describe("on a computer without the edge's secrets, before the app stops", () => {
    const without = async (dns: DeployPlan["dns"], forget: (values: never) => void) => {
      const h = await harness(dns);
      crashOn(h, "retarget deployed");
      await run(h, { to: "digitalocean" }).catch(() => undefined);
      expect((await moveOnDisk(h))?.step).toBe("deployed");
      const file = generatedValuesFile({ paths: h.paths });
      const values = JSON.parse(await readFile(file, "utf8"));
      forget(values as never);
      await writeFile(file, JSON.stringify(values));
      const error = await caught(run(h, {}));
      expect(trail(h.events)).not.toContain(`${OLD_IPV4} stop app`);
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      return error;
    };

    it("Fastly's client certificate", async () => {
      const error = await without(FASTLY, (values: { originTls: Record<string, string> }) => {
        delete values.originTls.ORIGIN_PULL_KEY;
      });
      expect(error.message).toContain("the client certificate Fastly proves itself with");
    });

    it("Gcore's secret header", async () => {
      const error = await without(GCORE, (values: { edgeOriginToken?: unknown }) => {
        delete values.edgeOriginToken;
      });
      expect(error.message).toContain("the secret header Gcore proves itself with");
    });
  });

  describe("the proof that the edge serves from the new server", () => {
    /** An app without data behind an edge that hides the request's name and still uses the old one. */
    const stillOld = async () => {
      const h = await harness(GCORE, { postgres: false });
      h.edgeApi.forwards = false;
      const fetch = h.deps.fetch;
      /** Whether the old app ran, at each request through the domain. */
      const ran: boolean[] = [];
      h.deps.fetch = async () => {
        const { app } = h.hosts.host(OLD_IPV4);
        ran.push(app);
        return new Response("", { status: app ? 200 : 502 });
      };
      return { h, fetch, ran };
    };
    const checking = async (h: MoveHarness) =>
      (await readServerAddresses(h.paths)).retarget?.edgeOrigin?.checking;

    it("starts the old app first when the run before died while it was stopped for the check", async () => {
      const { h, ran } = await stillOld();
      crashOn(h, "stop app");
      await run(h, { to: "digitalocean" }).catch(() => undefined);
      expect(h.hosts.host(OLD_IPV4).app).toBe(false);
      expect(await checking(h)).toEqual(expect.any(String));
      expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();

      ran.length = 0;
      const error = await caught(run(h, {}));
      // Visitors were served before OpsCrew waited for anything.
      expect(ran[0]).toBe(true);
      expect(error.message).toContain("Gcore still sends visitors to the old server");
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      expect(await checking(h)).toBeUndefined();
    });

    it("starts it before --finish waits for anything too", async () => {
      const { h, ran } = await stillOld();
      crashOn(h, "stop app");
      await run(h, { to: "digitalocean" }).catch(() => undefined);
      ran.length = 0;
      const error = await caught(
        finishRetarget(h.deps, { services: h.services, confirm: h.confirm }),
      );
      expect(ran[0]).toBe(true);
      expect(error.message).toContain("nothing was removed");
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    });

    it("starts it before the cloud's access is checked, by a run and by --finish", async () => {
      for (const again of [
        (h: MoveHarness) => run(h, {}),
        (h: MoveHarness) => finishRetarget(h.deps, { services: h.services, confirm: h.confirm }),
      ]) {
        const { h } = await stillOld();
        crashOn(h, "stop app");
        await run(h, { to: "digitalocean" }).catch(() => undefined);
        expect(h.hosts.host(OLD_IPV4).app).toBe(false);
        h.services.providers = {
          ...h.services.providers,
          digitalocean: {
            configured: true,
            verify: async () => ({ ok: false, message: "expired" }),
          },
        };
        const error = await caught(again(h));
        expect(error.code).toBe("CREDENTIALS_INVALID");
        expect(h.hosts.host(OLD_IPV4).app).toBe(true);
        expect(await checking(h)).toBeUndefined();
      }
    });

    it("names the command when another computer's check may have stopped it", async () => {
      const { h } = await stillOld();
      crashOn(h, "stop app");
      await run(h, { to: "digitalocean" }).catch(() => undefined);
      // Another computer's record doesn't say so.
      await updateServerAddresses(h.paths, (current) => ({
        ...current,
        retarget: { ...current.retarget, edgeOrigin: { at: "new" } },
      }));
      const error = await caught(run(h, {}));
      expect(error.message).toContain("within 5 minutes");
      expect(error.hint).toContain("on another computer");
      expect(error.hint).toContain("docker compose up -d app");
    });

    it("takes a stop that fails for no proof, and a later run goes on", async () => {
      const { h, fetch } = await stillOld();
      h.hosts.fail = (ip, op) =>
        ip === OLD_IPV4 && op === "stop app"
          ? { exitCode: 1, stdout: "", stderr: "daemon busy" }
          : undefined;
      const error = await caught(run(h, { to: "digitalocean" }));
      expect(error.message).toContain("could not stop the app on the old server");
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();
      expect(await checking(h)).toBeUndefined();

      h.hosts.fail = undefined;
      h.deps.fetch = fetch;
      expect((await run(h, {})).done).toBe(true);
      expect(h.hosts.host(OLD_IPV4).app).toBe(false);
      expect((await moveOnDisk(h))?.oldAppStoppedAt).toEqual(expect.any(String));
    });

    it("keeps the mark while the old app can't be started again", async () => {
      const { h } = await stillOld();
      h.hosts.fail = (ip, op) =>
        ip === OLD_IPV4 && op === "start app"
          ? { exitCode: 1, stdout: "", stderr: "daemon busy" }
          : undefined;
      await caught(run(h, { to: "digitalocean" }));
      expect(await checking(h)).toEqual(expect.any(String));
      const error = await caught(run(h, {}));
      expect(error.message).toContain("could not start the app on the old server");
      expect(error.hint).toContain("docker compose up -d app");

      h.hosts.fail = undefined;
      await caught(run(h, {}));
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      expect(await checking(h)).toBeUndefined();
    });

    it("is the stopped old app when the edge doesn't pass the request's name on", async () => {
      const h = await harness(GCORE);
      h.edgeApi.forwards = false;
      const result = await run(h, { to: "digitalocean" });
      expect(result.done).toBe(true);
      expect(h.hosts.host(OLD_IPV4).app).toBe(false);
      expect(h.reporter.text()).toContain("Gcore serves shop.example.com from the new Droplet");
    });

    it("stops an old app that still ran, and starts it again when only it had answered", async () => {
      const h = await harness(GCORE, { postgres: false });
      h.edgeApi.forwards = false;
      // The edge took the change, and still sends visitors to the old server.
      const fetch = h.deps.fetch;
      h.deps.fetch = async () =>
        new Response("", { status: h.hosts.host(OLD_IPV4).app ? 200 : 502 });
      const error = await caught(run(h, { to: "digitalocean" }));
      expect(error.message).toContain("Gcore still sends visitors to the old server");
      expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      expect((await moveOnDisk(h))?.step).toBe("switched");
      expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();
      expect(await origin(h)).toBe("new");

      h.deps.fetch = fetch;
      const again = await run(h, {});
      expect(again.done).toBe(true);
      expect(switches(h)).toHaveLength(1);
    });

    it("waits while the old server still gets the requests, without stopping its app", async () => {
      const h = await harness(GCORE, { postgres: false });
      const fetch = h.deps.fetch;
      h.deps.fetch = async (input, init) => {
        const name = new Headers(init?.headers).get("user-agent");
        const old = h.hosts.host(OLD_IPV4);
        if (name !== null) old.seen = [...(old.seen ?? []), name];
        return new Response("", { status: 200 });
      };
      const error = await caught(run(h, { to: "digitalocean" }));
      expect(error.message).toContain("Gcore still sends visitors to the old server");
      expect(trail(h.events)).not.toContain(`${OLD_IPV4} stop app`);
      h.deps.fetch = fetch;
      expect((await run(h, {})).done).toBe(true);
    });

    it("refuses to finish without one, and says nothing was removed", async () => {
      const h = await harness(GCORE);
      await run(h, { to: "digitalocean" });
      h.edgeApi.forwards = false;
      h.hosts.host(h.newServer.ipv4).seen = [];
      // Someone started the old app again.
      h.hosts.host(OLD_IPV4).app = true;
      const container = [...h.hosts.docker(OLD_IPV4).containers.values()].find(
        ({ name }) => name === "shop-app-1",
      );
      if (container !== undefined) container.state = "running";
      const error = await caught(
        finishRetarget(h.deps, { services: h.services, confirm: h.confirm }),
      );
      expect(error.message).toContain("nothing was removed");
    });
  });

  it("goes on in a second run when the check after the switch failed, and asks for no plan again", async () => {
    const h = await harness(BUNNY);
    const fetch = h.deps.fetch;
    h.deps.fetch = async () => new Response("", { status: 503 });
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain(
      "Bunny.net sends visitors to the new Droplet on DigitalOcean now",
    );
    expect(error.hint).toContain("can no longer be aborted");
    expect(await origin(h)).toBe("new");
    expect((await moveOnDisk(h))?.step).toBe("switched");

    h.deps.fetch = fetch;
    const applied = h.engine.applied.length;
    expect((await run(h, {})).done).toBe(true);
    expect(h.engine.applied).toHaveLength(applied);
  });

  it("knows the origin moved when the run died right after the switch's plan was applied", async () => {
    const h = await harness(BUNNY);
    crashOn(h, "retarget edge origin");
    await run(h, { to: "digitalocean" }).catch(() => undefined);
    expect(await origin(h)).toBe("new");
    expect((await run(h, {})).done).toBe(true);
    expect(switches(h)).toHaveLength(1);
  });

  it("says where Fastly may send visitors when its change failed, and --abort puts it back", async () => {
    const h = await harness(FASTLY);
    h.edgeApi.fail = true;
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("Fastly may already send visitors to the new Droplet");
    expect(await origin(h)).toBe("switching");
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);

    h.edgeApi.fail = false;
    h.edgeApi.address = h.newServer.ipv4;
    const aborted = await abortMove(h);
    expect(aborted.step).toBe("aborted");
    expect(h.edgeApi.address).toBe(OLD_IPV4);
    const back = h.events.findIndex(
      (e) => e.type === "approval" && e.title.includes("Fastly") && e.title.includes("old"),
    );
    const deleted = h.events.findIndex((e) => e.type === "apply" && e.deletes.length > 0);
    expect(back).toBeGreaterThan(0);
    expect(deleted).toBeGreaterThan(back);
  });

  it("points Bunny.net's origin back on --abort, when a switch had reached it", async () => {
    const h = await harness(BUNNY);
    h.engine.failApply = (effect) => (effect.edgeTo === undefined ? undefined : "Error: timeout");
    await caught(run(h, { to: "digitalocean" }));
    h.engine.failApply = undefined;
    // The part of it that reached the state.
    h.engine.state.edge = h.engine.state.servers.server?.id ?? "";
    expect(h.edgeLeadsTo()).toBe(h.newServer.ipv4);
    await abortMove(h);
    expect(h.edgeLeadsTo()).toBe(OLD_IPV4);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect(h.reporter.text()).toContain(
      "Bunny.net sends visitors to the old server on Hetzner Cloud again",
    );
  });

  it("can't be aborted once visitors reach the new server, as every move", async () => {
    const h = await harness(BUNNY);
    await run(h, { to: "digitalocean" });
    const error = await caught(abortMove(h));
    expect(error.message).toContain("can no longer be aborted");
    expect(h.edgeLeadsTo()).toBe(h.newServer.ipv4);
  });

  it("finishes: the old server goes, and the edge keeps the new one", async () => {
    const h = await harness(FASTLY);
    await run(h, { to: "digitalocean" });
    const calls = h.edgeApi.calls.length;
    const finished = await finishRetarget(h.deps, { services: h.services, confirm: h.confirm });
    expect(finished.step).toBe("finished");
    expect(h.edgeApi.calls).toHaveLength(calls);
    expect(h.edgeLeadsTo()).toBe(h.newServer.ipv4);
  });

  describe("when the old server is lost", () => {
    const lostOrigin = async (w: LostWorld) =>
      (await readServerAddresses(w.paths)).retarget?.edgeOrigin;

    for (const [name, dns] of [
      ["Bunny.net", BUNNY],
      ["Gcore", GCORE],
      ["Fastly", FASTLY],
    ] as const) {
      it(`${name} gets the new server as its origin, without one call to the old one`, async () => {
        const w = await lostWorld({ from: "hetzner", edgeDns: dns });
        expect(await w.settle()).toMatchObject({ step: "switched", done: true });
        expect(w.edgeLeadsTo()).toBe(w.newServer.ipv4);
        expect(await lostOrigin(w)).toMatchObject({ at: "new", proven: expect.any(String) });
        expect(w.reporter.text()).toContain(`${name} serves ${DOMAIN} from the new Droplet`);
        expect(await finishLost(w)).toMatchObject({ step: "finished", done: true });
        expectGated(w.events);
        expect(w.touched).toEqual([]);
      });
    }

    it("a server deleted at its provider is a proof where the edge hides the request's name", async () => {
      const w = await lostWorld({ from: "hetzner", edgeDns: GCORE });
      w.edgeApi.forwards = false;
      expect(await w.settle()).toMatchObject({ step: "switched", done: true });
      expect(await lostOrigin(w)).toMatchObject({ at: "new" });
      expect(w.touched).toEqual([]);
    });

    it("a server that only stays silent is none: it may still answer the edge", async () => {
      const w = await lostWorld({ from: "contabo", edgeDns: GCORE });
      w.engine.gone.clear();
      w.provider.lists = [{ ...w.server, status: "stopped", cancelledUntil: "2026-11-01" }];
      w.edgeApi.forwards = false;
      const error = await caught(w.settle());
      expect(error.message).toContain("can't tell whether Gcore serves it from there");
      expect(await lostOrigin(w)).toEqual({ at: "new" });

      w.edgeApi.forwards = true;
      expect(await w.settle({})).toMatchObject({ step: "switched", done: true });
      expect(w.touched).toEqual([]);
    });
  });

  it("asks a script for the plan that points Fastly back on --abort", async () => {
    const h = await harness(FASTLY, { interactive: false });
    h.edgeApi.fail = true;
    await caught(drive(h, { to: "digitalocean", allowDowntime: true }));
    expect(await origin(h)).toBe("switching");
    h.edgeApi.fail = false;
    h.edgeApi.address = h.newServer.ipv4;
    h.cli.approve = undefined;
    const shown = await abortRetarget(h.deps, { services: h.services });
    expect(shown.done).toBe(false);
    expect(shown.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.edgeApi.calls).toEqual([]);
    expect(h.edgeApi.address).toBe(h.newServer.ipv4);
  });

  describe("refuses before anything is changed", () => {
    const refusal = async (h: MoveHarness) => {
      const error = await caught(run(h, { to: "digitalocean" }));
      expect(error.message).toContain("Nothing was changed");
      expect(await moveOnDisk(h)).toBeUndefined();
      expect(h.engine.applied).toEqual([]);
      return error;
    };

    it("Bunny.net with DNS OpsCrew can't write: no certificate for the new server", async () => {
      const error = await refusal(await harness(behind("bunny", "none")));
      expect(error.message).toContain("publicly trusted certificate");
      expect(error.hint).toContain("dns.provider");
    });

    it("Fastly in front of a server that takes requests from anyone", async () => {
      const h = await harness(FASTLY);
      const { security } = h.plan;
      await writePlan(h.deps, h.paths.files.plan, {
        ...h.plan,
        security: { ...security, httpAllowedFrom: "any" },
      });
      const error = await refusal(h);
      expect(error.hint).toContain("security.httpAllowedFrom");
    });

    it("a computer without the header's secret", async () => {
      const h = await harness(GCORE);
      const file = generatedValuesFile({ paths: h.paths });
      const { edgeOriginToken: _token, ...others } = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify(others));
      const error = await refusal(h);
      expect(error.message).toContain("secret header");
    });
  });

  it("needs the client certificate Fastly shows before anything is changed", async () => {
    const h = await harness(FASTLY);
    const file = generatedValuesFile({ paths: h.paths });
    const values = JSON.parse(await readFile(file, "utf8"));
    delete values.originTls.ORIGIN_PULL_KEY;
    await writeFile(file, JSON.stringify(values));
    const error = await caught(run(h, { to: "digitalocean" }));
    expect(error.message).toContain("the client certificate Fastly proves itself with");
    expect(await moveOnDisk(h)).toBeUndefined();
    expect(h.engine.applied).toEqual([]);
  });

  it("switches the records at Bunny, and waits until the domain resolves to the new server", async () => {
    const h = await harness(RECORDS);
    const result = await run(h, { to: "digitalocean" });
    expect(result.done).toBe(true);
    expect(switches(h)).toEqual([
      ["module.edge.bunnynet_dns_record.a[0]", "module.edge.bunnynet_dns_record.aaaa[0]"],
    ]);
    expect(h.events.some((e) => e.type === "resolve")).toBe(true);
    expect(h.handler.requests.some(({ details }) => details.includes("records are updated"))).toBe(
      true,
    );
    // A server that visitors reach directly gets its certificate as every other one.
    expect(h.certificateHost.applies).toEqual([]);
    expect(await origin(h)).toBeUndefined();
  });
});
