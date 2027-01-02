import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest, FetchLike, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { checkEnvironmentKey, OPENLITESPEED_COMMAND } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  workflowPathFor,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import {
  ensureEdgeOriginToken,
  readEdgeOriginToken,
  setupThirdPartyEdge,
  syncEdgeOriginHeader,
  writeEdgeOriginToken,
} from "../provision/edge-origin-token";
import type { GitHubApi } from "../provision/types";
import { ensureStatePassphrase, recordServerAddress } from "../shared";
import { FakeHold } from "../shared/__fixtures__/app-hold";
import { namedPauseHash } from "../shared/deploy-pause";
import { ensureDeployKey } from "../shared/ssh-keys";
import {
  createTestPhaseDeps,
  FakeEngine,
  FakeSecretStore,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  withServerSecrets,
  writeFakeState,
} from "../testing";
import { FakePipelines } from "./__fixtures__/pipelines";
import { nextEdgeOriginTokenFile, rotateEdgeOriginToken } from "./edge-origin-token";
import { credentialsRecordFile, readCredentialsRecord } from "./record";

const tempDirs: string[] = [];
/** The hold says which run took it. */
const HELD = /^rotation edge-origin-token:[0-9a-f]{16}$/;
const API_KEY = fakeSecret("generic-password", "bunny-rotate-key");

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeDeps(
  approve: boolean,
  env: Record<string, string> = {},
): Promise<TestPhaseDeps> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-edge-rotate-"));
  tempDirs.push(root);
  const deps = await createTestPhaseDeps({
    root,
    approvalHandler: new ScriptedApprovalHandler(() => approve),
    env: { BUNNYNET_API_KEY: API_KEY, ...env },
  });
  await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
  await ensureDeployKey(deps.paths, deps.redactor);
  return deps;
}

function bunnyPlan(
  dnsProvider: "bunny" | "cloudflare" = "bunny",
  edge: "caddy" | "nginx" | "openlitespeed" = "caddy",
) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
      edge,
    },
    dns: {
      provider: dnsProvider,
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
      www: false,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { httpAllowedFrom: "edge", wafCustomRules: true },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 4.5, currency: "EUR" },
      breakdown: [{ item: "Hetzner cx23", monthly: { amount: 4.5, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-11-26T00:00:00.000Z",
    },
  });
}

function fakeBunnyApi(opts: { initialToken?: string; failUpsertOnce?: boolean } = {}) {
  const events: string[] = [];
  let currentToken = opts.initialToken;
  let shouldFailUpsert = opts.failUpsertOnce === true;

  const fetch: FetchLike = (async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("/dnszone")) {
      return new Response(JSON.stringify({ Items: [{ Id: 777, Domain: "example.com" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("/edgerules/addOrUpdate") && init?.method === "POST") {
      if (shouldFailUpsert) {
        shouldFailUpsert = false;
        events.push("edge:failed");
        return new Response("temporary Bunny error", { status: 503 });
      }
      const body = JSON.parse(String(init.body)) as { ActionParameter2: string };
      currentToken = body.ActionParameter2;
      events.push(`edge:set:${currentToken.slice(0, 6)}`);
      return new Response(null, { status: 201 });
    }
    if (href.includes("/pullzone/")) {
      return new Response(
        JSON.stringify({
          Id: 55,
          Name: "opscrew-shop",
          EdgeRules:
            currentToken === undefined
              ? []
              : [
                  {
                    Guid: "guid-1",
                    ActionType: 6,
                    ActionParameter1: "X-OpsCrew-Origin-Token",
                    ActionParameter2: currentToken,
                    Description: "OpsCrew origin verification header",
                    Enabled: true,
                    Triggers: [{ Type: 0, PatternMatches: ["*"], Parameter1: "" }],
                  },
                ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as FetchLike;

  return { events, fetch, getCurrentToken: () => currentToken };
}

function fakeRemote(events: string[], snippets: string[]): (host: string) => RemoteExec {
  return (host) => ({
    host,
    async run(command, options) {
      const stdin = options?.input ?? "";
      snippets.push(stdin);
      const isDual = stdin.includes("|");
      events.push(isDual ? "server:dual-accept" : "server:narrow");
      expect(command).toContain("/srv/edge/tls/shop/origin-token.caddy");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
}

describe("third-party edge setup and zero-downtime edge-origin-token rotation (036 PR 2)", () => {
  it("B1: verifies BUNNYNET_API_KEY, redacts it, looks up dnsZoneId, and syncs origin header via registry", async () => {
    const deps = await makeDeps(true);
    const plan = bunnyPlan("bunny");
    const bunny = fakeBunnyApi();

    const setup = await setupThirdPartyEdge(deps, plan, { edgeFetch: bunny.fetch });
    expect(setup).toEqual({
      id: "bunny",
      envVar: "BUNNYNET_API_KEY",
      apiKey: API_KEY,
      dnsZoneId: 777,
      dnsZoneName: "example.com",
    });
    expect(deps.redactor.redact(`key=${API_KEY}`)).not.toContain(API_KEY);

    const token = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const synced = await syncEdgeOriginHeader(deps, plan, {
      resourceId: "55",
      token: token.current,
      apiKey: API_KEY,
      command: "opscrew provision",
      fetch: bunny.fetch,
    });
    expect(synced.applied).toBe(true);
    expect(bunny.getCurrentToken()).toBe("11".repeat(32));
  });

  it("rotates in order: approve -> server dual-accept -> edge switch -> server narrow, dropping previous", async () => {
    const deps = await makeDeps(true);
    const plan = bunnyPlan("bunny");
    const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const bunny = fakeBunnyApi({ initialToken: initial.current });
    const snippets: string[] = [];

    const result = await rotateEdgeOriginToken(deps, plan, {
      resourceId: "55",
      fetch: bunny.fetch,
      remote: fakeRemote(bunny.events, snippets),
      randomBytes: () => Buffer.alloc(32, 0x22),
    });

    const next = "22".repeat(32);
    expect(result.rotated).toBe(true);
    expect(result.proxy).toBe("caddy");
    expect(result.serverPath).toBe("/srv/edge/tls/shop/origin-token.caddy");
    expect(bunny.events).toEqual(["server:dual-accept", "edge:set:222222", "server:narrow"]);
    expect(snippets[0]).toContain(`${next}|${initial.current}`);
    expect(snippets[1]).toContain(`^(${next})$`);
    expect(snippets[1]).not.toContain(initial.current);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: next });
    expect(deps.redactor.redact(`t=${next} old=${initial.current}`)).not.toContain(next);
    expect(deps.redactor.redact(`t=${next} old=${initial.current}`)).not.toContain(initial.current);
  });

  it("writes the store on the app's own server twice, both writes approved before the first change (122)", async () => {
    const deps = await makeDeps(true);
    const plan = withServerSecrets(bunnyPlan("bunny"));
    const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const bunny = fakeBunnyApi({ initialToken: initial.current });
    const snippets: string[] = [];
    const store = new FakeSecretStore(
      { OPSCREW_APP_ENV: "", OPSCREW_EDGE_ORIGIN_TOKEN: initial.current },
      fakeRemote(bunny.events, snippets)("203.0.113.10"),
    );
    await store.reach(deps);
    store.onApply = () => bunny.events.push("store");
    await rotateEdgeOriginToken(deps, plan, {
      resourceId: "55",
      fetch: bunny.fetch,
      remote: store.remote,
      host: store.services.host,
      randomBytes: () => Buffer.alloc(32, 0x22),
    });
    const next = "22".repeat(32);
    // The old token stays valid at the server until the edge sends the new one.
    expect(bunny.events).toEqual([
      "store",
      "server:dual-accept",
      "edge:set:222222",
      "server:narrow",
      "store",
    ]);
    expect(store.applied.map(({ sent }) => sent.OPSCREW_EDGE_ORIGIN_TOKEN)).toEqual([
      `${next}\n${initial.current}`,
      next,
    ]);
    expect(store.secrets).toEqual({ OPSCREW_APP_ENV: "", OPSCREW_EDGE_ORIGIN_TOKEN: next });
    for (const { plan: hostPlan } of store.applied) {
      const text = JSON.stringify(hostPlan);
      expect(text).not.toContain(next);
      expect(text).not.toContain(initial.current);
    }
  });

  it("changes nothing when the write on the app's own server is refused (122)", async () => {
    const deps = await makeDeps(true);
    const plan = withServerSecrets(bunnyPlan("bunny"));
    const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const bunny = fakeBunnyApi({ initialToken: initial.current });
    const store = new FakeSecretStore(
      { OPSCREW_APP_ENV: "", OPSCREW_EDGE_ORIGIN_TOKEN: initial.current },
      fakeRemote(bunny.events, [])("203.0.113.10"),
    );
    // Something else wrote the set last.
    await store.reach(deps, { byOther: true });
    await expect(
      rotateEdgeOriginToken(deps, plan, {
        resourceId: "55",
        fetch: bunny.fetch,
        ...store.services,
        randomBytes: () => Buffer.alloc(32, 0x22),
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(bunny.events).toEqual([]);
    expect(store.applied).toEqual([]);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: initial.current });
  });

  it("names no Git host as unchanged where the app's own server keeps the secret (122)", async () => {
    const deps = await makeDeps(false);
    await writeEdgeOriginToken(deps, { current: "11".repeat(32) });
    const bunny = fakeBunnyApi({ initialToken: "11".repeat(32) });
    const rotation = rotateEdgeOriginToken(deps, withServerSecrets(bunnyPlan("bunny")), {
      resourceId: "55",
      fetch: bunny.fetch,
    });
    await expect(rotation).rejects.toThrow(
      "Nothing was changed locally, on your server, or at the edge provider.",
    );
  });

  it("B4: a refused rotation changes nothing locally, on the server, or on Bunny", async () => {
    const deps = await makeDeps(false);
    const plan = bunnyPlan("bunny");
    const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const bunny = fakeBunnyApi({ initialToken: initial.current });
    const snippets: string[] = [];

    await expect(
      rotateEdgeOriginToken(deps, plan, {
        resourceId: "55",
        fetch: bunny.fetch,
        remote: fakeRemote(bunny.events, snippets),
        randomBytes: () => Buffer.alloc(32, 0x22),
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });

    expect(bunny.events).toEqual([]);
    expect(snippets).toEqual([]);
    expect(bunny.getCurrentToken()).toBe(initial.current);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: initial.current });
  });

  describe("on a Git host that isn't GitHub (#775)", () => {
    const [oldToken, nextToken] = ["11".repeat(32), "22".repeat(32)] as [string, string];

    async function onHost(id: "forgejo" | "gitea", given: { failUpsertOnce?: boolean } = {}) {
      const plan = bunnyPlan("bunny");
      const provider = `${id}-actions` as const;
      const at = DeployPlanSchema.parse({
        ...plan,
        cicd: {
          provider,
          branch: "main",
          workflowPath: workflowPathFor(undefined, undefined, provider),
          deployTags: { enabled: false },
        },
        supplyChain: { ...plan.supplyChain, sign: false },
      });
      const deps = await makeDeps(true);
      await writeEdgeOriginToken(deps, { current: oldToken });
      const bunny = fakeBunnyApi({ initialToken: oldToken, ...given });
      const host = new FakePipelines(id, bunny.events);
      const hold = new FakeHold((step) => bunny.events.push(`app ${step}`));
      const snippets: string[] = [];
      const edge = fakeRemote(bunny.events, snippets);
      const remote = (address: string): RemoteExec => ({
        host: address,
        run: async (command, options) =>
          hold.answer(command, options?.input) ?? edge(address).run(command, options),
      });
      const clock = { now: 0, sleep: async (_ms: number): Promise<void> => {} };
      const runOn = (computer: PhaseDeps, byte = 0x22, on: DeployPlan = at) =>
        rotateEdgeOriginToken(computer, on, {
          resourceId: "55",
          fetch: bunny.fetch,
          platform: host.setup(),
          remote,
          sleep: async (ms) => {
            clock.now += ms;
            await clock.sleep(ms);
          },
          now: () => clock.now,
          randomBytes: () => Buffer.alloc(32, byte),
        });
      const run = () => runOn(deps);
      /** The host refuses the last secret: the edge sends the new token already. */
      const refuseLast = () => {
        const store = host.setSecret.bind(host);
        host.setSecret = async (remote, name, value, options) => {
          if (!value.includes("\n")) {
            host.setSecret = store;
            host.failing = [name];
          }
          return store(remote, name, value, options);
        };
      };
      return { deps, at, bunny, host, hold, snippets, clock, refuseLast, run, runOn };
    }

    it.each(["forgejo", "gitea"] as const)(
      "keeps the order on %s with the app held from the first change to the last",
      async (id) => {
        const { deps, bunny, host, hold, run } = await onHost(id);
        const values: string[] = [];
        const store = host.setSecret.bind(host);
        host.setSecret = async (remote, name, value, options) => {
          values.push(value);
          return store(remote, name, value, options);
        };
        await run();
        expect(bunny.events).toEqual([
          "app hold",
          "secret OPSCREW_EDGE_ORIGIN_TOKEN",
          "server:dual-accept",
          "edge:set:222222",
          "server:narrow",
          "secret OPSCREW_EDGE_ORIGIN_TOKEN",
          "app release",
        ]);
        expect(values).toEqual([`${nextToken}\n${oldToken}`, nextToken]);
        expect(hold.line).toBeUndefined();
        expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
      },
    );

    it("keeps the hold and both tokens after any stop, and goes on with the same pair", async () => {
      const { deps, bunny, host, hold, refuseLast, run } = await onHost("forgejo", {
        failUpsertOnce: true,
      });
      const both = { current: nextToken, previous: oldToken };
      // The host refuses the first secret: the server and the edge still have the old token alone.
      host.failing = ["OPSCREW_EDGE_ORIGIN_TOKEN"];
      await expect(run()).rejects.toThrow("The app stays held");
      expect(hold.line).toMatch(HELD);
      expect(await readEdgeOriginToken(deps)).toEqual(both);
      expect(bunny.getCurrentToken()).toBe(oldToken);
      // The edge refuses: the server takes both.
      await expect(run()).rejects.toThrow("The app stays held");
      expect(await readEdgeOriginToken(deps)).toEqual(both);
      expect(host.secrets.get("OPSCREW_EDGE_ORIGIN_TOKEN")).toBe(`${nextToken}\n${oldToken}`);
      // The host refuses the last secret: the edge sends the new token, which the server takes.
      refuseLast();
      await expect(run()).rejects.toThrow("The app stays held");
      expect(bunny.getCurrentToken()).toBe(nextToken);
      expect(await readEdgeOriginToken(deps)).toEqual(both);
      expect(hold.line).toMatch(HELD);
      await run();
      expect(hold.line).toBeUndefined();
      expect(host.secrets.get("OPSCREW_EDGE_ORIGIN_TOKEN")).toBe(nextToken);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
    });

    it("is refused on another computer once it began, which doesn't know the token the edge sends", async () => {
      const { deps, bunny, hold, refuseLast, run, runOn } = await onHost("forgejo");
      const other = await makeDeps(true);
      await writeEdgeOriginToken(other, { current: oldToken });
      refuseLast();
      await expect(run()).rejects.toThrow("The app stays held");
      expect(bunny.getCurrentToken()).toBe(nextToken);
      const before = [...bunny.events];
      for (const again of [1, 2]) {
        await expect(runOn(other, 0x33), String(again)).rejects.toThrow(
          "An earlier run of this rotation began on another computer",
        );
      }
      // Not one request of a visitor is refused meanwhile: the server still takes the edge's token.
      expect(bunny.events).toEqual(before);
      expect(hold.line).toMatch(HELD);
      expect(await readEdgeOriginToken(other)).toEqual({ current: oldToken });
      await run();
      expect(hold.line).toBeUndefined();
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
    });

    /** A run that wrote its mark and was stopped before it had the hold. */
    const stoppedBeforeTheHold = async ({
      hold,
      clock,
      run,
    }: Pick<Awaited<ReturnType<typeof onHost>>, "hold" | "clock" | "run">) => {
      const stopped = new Promise<void>((resolve) => {
        clock.sleep = () => {
          resolve();
          return new Promise(() => {});
        };
      });
      void run();
      await stopped;
      hold.line = undefined;
      clock.sleep = async () => {};
    };

    it("never takes another computer's hold for the one its own stopped run was about to take", async () => {
      const world = await onHost("forgejo");
      const { deps, bunny, hold, refuseLast, run, runOn } = world;
      await stoppedBeforeTheHold(world);
      const other = await makeDeps(true);
      await writeEdgeOriginToken(other, { current: oldToken });
      refuseLast();
      await expect(runOn(other, 0x33)).rejects.toThrow("The app stays held");
      const [others, line] = ["33".repeat(32), hold.line];
      expect(bunny.getCurrentToken()).toBe(others);
      const before = [...bunny.events];
      await expect(run()).rejects.toThrow("began on another computer");
      expect(bunny.events).toEqual(before);
      expect(hold.line).toBe(line);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
      await runOn(other, 0x33);
      expect(hold.line).toBeUndefined();
      expect(bunny.getCurrentToken()).toBe(others);
    });

    it("goes on with its own token after a run that was stopped before it had the hold", async () => {
      const world = await onHost("gitea");
      await stoppedBeforeTheHold(world);
      await world.run();
      expect(world.hold.line).toBeUndefined();
      expect(await readEdgeOriginToken(world.deps)).toEqual({ current: nextToken });
    });

    it("is refused when another computer began while this one waited for its approval", async () => {
      const { deps, bunny, host, hold, run } = await onHost("forgejo");
      const others = `rotation edge-origin-token:${"b".repeat(16)}`;
      // Looked at once before the approval: what this run sees of a hold then is out of date.
      const list = host.listPipelineRuns.bind(host);
      host.listPipelineRuns = async () => {
        hold.line = others;
        return list();
      };
      await expect(run()).rejects.toThrow("began on another computer");
      expect(bunny.events).toEqual([]);
      expect(hold.line).toBe(others);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
    });

    it.each(["both tokens", "its mark"] as const)(
      "never takes over a hold that doesn't say whose it is, and names the way out (it keeps %s)",
      async (kept) => {
        const { deps, bunny, hold, run } = await onHost("forgejo");
        const both = { current: nextToken, previous: oldToken };
        if (kept === "both tokens") await writeEdgeOriginToken(deps, both);
        else await writeFile(nextEdgeOriginTokenFile(deps), `${nextToken}\nbegun\n`);
        hold.line = "rotation edge-origin-token";
        await expect(run()).rejects.toMatchObject({
          message: expect.stringContaining("doesn't say which computer began it"),
          hint: expect.stringContaining(
            "delete .snapshots/.held in the app's folder on its server",
          ),
        });
        expect(bunny.events).toEqual([]);
        expect(hold.line).toBe("rotation edge-origin-token");
        // The way out it names.
        hold.line = undefined;
        await run();
        expect(bunny.getCurrentToken()).toBe(nextToken);
        expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
      },
    );

    it("is refused before anything is asked where another computer has rotated it since", async () => {
      const { deps, bunny, run } = await onHost("forgejo");
      await writeArtifact("credentials", credentialsRecordFile(deps.paths), {
        schemaVersion: 1,
        environments: {
          prod: { "edge-origin-token": { rotatedAt: "2026-11-08T09:00:00.000Z", generation: 2 } },
        },
      });
      await expect(run()).rejects.toThrow("This computer has older values of edge-origin-token");
      expect(bunny.events).toEqual([]);
    });

    it("goes on after a run that was killed while it waited under the hold", async () => {
      const { deps, bunny, hold, clock, run } = await onHost("gitea");
      const killed = new Promise<void>((resolve) => {
        clock.sleep = () => {
          resolve();
          return new Promise(() => {});
        };
      });
      void run();
      await killed;
      expect(hold.line).toMatch(HELD);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
      clock.sleep = async () => {};
      await run();
      expect(hold.line).toBeUndefined();
      expect(bunny.getCurrentToken()).toBe(nextToken);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
    });

    it("keeps the hold while a deploy that may have read both tokens runs, and then only ends it", async () => {
      const { deps, bunny, host, hold, clock, run } = await onHost("forgejo");
      const list = host.listPipelineRuns.bind(host);
      let ended = false;
      host.listPipelineRuns = async () => {
        host.listed = !ended && bunny.getCurrentToken() === nextToken ? ["running"] : ["success"];
        return list();
      };
      await expect(run()).rejects.toThrow("It may have read the old secrets. The app stays held");
      expect(hold.line).toMatch(HELD);
      // The secrets have changed: what is left is the wait and the hold.
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
      bunny.events.length = 0;
      ended = true;
      const from = clock.now;
      await run();
      expect(clock.now).toBeGreaterThan(from);
      expect(bunny.events).toEqual(["app release"]);
      expect(hold.line).toBeUndefined();
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
      const record = await readCredentialsRecord(deps);
      expect(record.environments.prod?.["edge-origin-token"]?.generation).toBe(2);
    });

    it("ends its own hold where the app no longer has such an edge", async () => {
      const { deps, at, bunny, hold, runOn } = await onHost("forgejo");
      const without = { ...at, security: { ...at.security, httpAllowedFrom: "any" as const } };
      const refused = "does not use a shared-header edge provider";
      await expect(runOn(deps, 0x22, without)).rejects.toThrow(refused);
      expect(bunny.events).toEqual([]);
      for (const line of [
        "rotation edge-origin-token",
        `rotation edge-origin-token:${"a".repeat(16)}`,
      ]) {
        hold.line = line;
        await expect(runOn(deps, 0x22, without), line).rejects.toThrow("OpsCrew ended that");
        expect(hold.line, line).toBeUndefined();
      }
      expect(bunny.events).toEqual(["app release", "app release"]);
      expect(hold.line).toBeUndefined();
      // Another operation's stays.
      hold.line = "rotation access-token";
      await expect(runOn(deps, 0x22, without)).rejects.toThrow(refused);
      expect(hold.line).toBe("rotation access-token");
    });

    it("asks nothing before the app's first deploy, which makes the folder the hold is in", async () => {
      const { deps, bunny, hold, run } = await onHost("forgejo");
      hold.folder = false;
      await expect(run()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("was never deployed"),
        hint: expect.stringMatching(
          /^Deploy the app first: run `opscrew provision`, merge its pull request .*`opscrew rotate edge-origin-token` again\.$/,
        ),
      });
      expect(bunny.events).toEqual([]);
      expect((deps.approvalHandler as ScriptedApprovalHandler).requests).toEqual([]);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
      expect(existsSync(nextEdgeOriginTokenFile(deps))).toBe(false);
    });

    it("changes nothing while something else holds the app", async () => {
      const { deps, bunny, hold, run } = await onHost("gitea");
      hold.line = `rotation ${"a".repeat(64)}`;
      await expect(run()).rejects.toThrow("A credential rotation holds the app");
      expect(bunny.events).toEqual([]);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
    });
  });

  describe("on GitHub (#775)", () => {
    const [oldToken, nextToken] = ["11".repeat(32), "22".repeat(32)] as [string, string];
    const SECRET = "OPSCREW_EDGE_ORIGIN_TOKEN";

    async function onGitHub(given: { failUpsertOnce?: boolean } = {}) {
      const plan = bunnyPlan("bunny");
      const deps = await makeDeps(true);
      await writeEdgeOriginToken(deps, { current: oldToken });
      const bunny = fakeBunnyApi({ initialToken: oldToken, ...given });
      const { events } = bunny;
      const hold = new FakeHold((step) => events.push(`app ${step}`));
      const values: string[] = [];
      const state = { variable: undefined as string | undefined, now: 0 };
      const runs = { running: () => false };
      const api = {
        getRepoVariable: async () => state.variable,
        setRepoVariable: async (_owner: string, _repo: string, _name: string, value: string) => {
          state.variable = value;
          events.push("pause");
        },
        deleteRepoVariable: async () => {
          state.variable = undefined;
          events.push("resume");
        },
        listWorkflowRuns: async () => (runs.running() ? [{ status: "in_progress" }] : []),
        setActionsSecret: async (_owner: string, _repo: string, name: string, value: string) => {
          values.push(value);
          events.push(`secret ${name}`);
        },
      } as unknown as GitHubApi;
      const edge = fakeRemote(events, []);
      const runOn = (computer: PhaseDeps, on: DeployPlan = plan, byte = 0x22) =>
        rotateEdgeOriginToken(computer, on, {
          resourceId: "55",
          fetch: bunny.fetch,
          github: { api, owner: "acme", repo: "shop" },
          remote: (address) => ({
            host: address,
            run: async (command, options) =>
              hold.answer(command, options?.input) ?? edge(address).run(command, options),
          }),
          sleep: async (ms) => {
            state.now += ms;
          },
          now: () => state.now,
          randomBytes: () => Buffer.alloc(32, byte),
        });
      const run = () => runOn(deps);
      return { deps, plan, bunny, events, hold, values, state, runs, run, runOn };
    }
    const CHANGES = [
      `secret ${SECRET}`,
      "server:dual-accept",
      "edge:set:222222",
      "server:narrow",
      `secret ${SECRET}`,
    ];

    it("pauses the deploys and holds the app from the first change to the last", async () => {
      const { deps, events, hold, values, state, run } = await onGitHub();
      await run();
      expect(events).toEqual(["pause", "app hold", ...CHANGES, "app release", "resume"]);
      expect(values).toEqual([`${nextToken}\n${oldToken}`, nextToken]);
      expect(hold.line).toBeUndefined();
      expect(state.variable).toBeUndefined();
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
    });

    it.each(["before the pause", "between the pause and the hold"] as const)(
      "waits for a deploy that started %s, which may write the old token back",
      async (when) => {
        const { deps, bunny, events, hold, state, runs, run } = await onGitHub();
        const before = when === "before the pause";
        let ends = Number.POSITIVE_INFINITY;
        runs.running = () => state.now < ends && (before || hold.line !== undefined);
        // It doesn't end: nothing changes, and nothing stays paused or held.
        await expect(run()).rejects.toThrow("still runs after");
        expect(events).toEqual(
          before ? ["pause", "resume"] : ["pause", "app hold", "app release", "resume"],
        );
        expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
        expect(bunny.getCurrentToken()).toBe(oldToken);
        // It ends: every change comes after it.
        events.length = 0;
        ends = state.now + 120_000;
        const look = runs.running;
        runs.running = () => {
          const running = look();
          if (running) expect(events).not.toContain(`secret ${SECRET}`);
          return running;
        };
        await run();
        expect(state.now).toBeGreaterThanOrEqual(ends);
        expect(events).toEqual(["pause", "app hold", ...CHANGES, "app release", "resume"]);
        expect(bunny.getCurrentToken()).toBe(nextToken);
      },
    );

    it("keeps the hold until a deploy that started under it with the old token has ended", async () => {
      const { bunny, events, hold, state, runs, run } = await onGitHub();
      // Started by hand with an image, so the pause doesn't stop it; it reads the secret, then the hold.
      let ends: number | undefined;
      runs.running = () => {
        if (bunny.getCurrentToken() === oldToken) return false;
        ends ??= state.now + 60_000;
        if (state.now >= ends) return false;
        expect(hold.line).toMatch(HELD);
        return true;
      };
      await run();
      expect(ends).toBeDefined();
      expect(events.slice(-2)).toEqual(["app release", "resume"]);
    });

    it("stays paused and held when the edge refuses, and goes on with the same pair", async () => {
      const { deps, plan, hold, state, run } = await onGitHub({ failUpsertOnce: true });
      await expect(run()).rejects.toThrow(
        "The app's deploys stay paused (OPSCREW_DEPLOY_PAUSED) until `opscrew rotate edge-origin-token` finishes. So does the app's hold",
      );
      expect(hold.line).toMatch(HELD);
      const paused = JSON.parse(state.variable ?? "{}") as Record<string, { hash: string }>;
      const hash = namedPauseHash("edge-origin-token", "prod", plan.app.name);
      expect(Object.values(paused)).toEqual([
        expect.objectContaining({ reason: "rotation", hash }),
      ]);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken, previous: oldToken });
      await run();
      expect(hold.line).toBeUndefined();
      expect(state.variable).toBeUndefined();
      expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
    });

    it("is refused on another computer by its pause too, and ends both where the edge is gone", async () => {
      const { plan, events, hold, state, run, runOn } = await onGitHub({ failUpsertOnce: true });
      const other = await makeDeps(true);
      await writeEdgeOriginToken(other, { current: oldToken });
      await expect(run()).rejects.toThrow("stay paused");
      events.length = 0;
      for (const line of [hold.line, undefined]) {
        hold.line = line;
        await expect(runOn(other)).rejects.toThrow("began on another computer");
      }
      expect(events).toEqual([]);
      expect(state.variable).toBeDefined();
      const without = { ...plan, security: { ...plan.security, httpAllowedFrom: "any" as const } };
      await expect(runOn(other, without)).rejects.toThrow("OpsCrew ended that");
      expect(events).toEqual(["resume"]);
      expect(state.variable).toBeUndefined();
    });

    it("never takes another computer's pause for its own stopped run's, without a hold either", async () => {
      const { deps, plan, bunny, events, hold, state, run, runOn } = await onGitHub();
      // This computer's run was stopped before it paused anything.
      const mark = `${nextToken}\nbegun ${"2".repeat(16)}\n`;
      await writeFile(nextEdgeOriginTokenFile(deps), mark);
      // Another one changed everything and ended its hold, but not the pause.
      const other = await makeDeps(true);
      await writeEdgeOriginToken(other, { current: oldToken });
      let paused: string | undefined;
      hold.refusesNew = () => {
        paused = state.variable;
        return false;
      };
      await runOn(other, plan, 0x33);
      state.variable = paused;
      expect(JSON.stringify(paused)).toContain("3".repeat(16));
      events.length = 0;
      await expect(run()).rejects.toThrow("began on another computer");
      expect(events).toEqual([]);
      expect(bunny.getCurrentToken()).toBe("33".repeat(32));
      // The same pause with this computer's run in it is its own.
      state.variable = paused?.replaceAll("3".repeat(16), "2".repeat(16));
      await run();
      expect(bunny.getCurrentToken()).toBe(nextToken);
      expect(state.variable).toBeUndefined();
    });

    it("asks nothing and changes nothing while a move pauses the deploys", async () => {
      const { deps, plan, events, state, run } = await onGitHub();
      state.variable = JSON.stringify({
        [checkEnvironmentKey(plan)]: { reason: "move", since: "2026-11-08T09:00:00Z" },
      });
      await expect(run()).rejects.toThrow("are paused for a move since");
      expect(events).toEqual([]);
      expect(await readEdgeOriginToken(deps)).toEqual({ current: oldToken });
    });
  });

  it("B4: a failed mid-rotation preserves {current, previous} and rerunning resumes with that exact pair", async () => {
    const deps = await makeDeps(true);
    const plan = bunnyPlan("bunny");
    const oldToken = "11".repeat(32);
    const nextToken = "22".repeat(32);
    await writeEdgeOriginToken(deps, { current: oldToken });
    const bunny = fakeBunnyApi({ initialToken: oldToken, failUpsertOnce: true });
    const snippets: string[] = [];

    // First run fails at the Bunny API call AFTER server dual-accept was installed.
    await expect(
      rotateEdgeOriginToken(deps, plan, {
        resourceId: "55",
        fetch: bunny.fetch,
        remote: fakeRemote(bunny.events, snippets),
        randomBytes: () => Buffer.alloc(32, 0x22),
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });

    // Local state keeps BOTH nextToken and oldToken so oldToken is never dropped.
    expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken, previous: oldToken });

    // Second run with DIFFERENT randomBytes (0x33) MUST resume with (nextToken, oldToken), NOT 0x33!
    const resumed = await rotateEdgeOriginToken(deps, plan, {
      resourceId: "55",
      fetch: bunny.fetch,
      remote: fakeRemote(bunny.events, snippets),
      randomBytes: () => Buffer.alloc(32, 0x33),
    });

    expect(resumed.rotated).toBe(true);
    expect(bunny.getCurrentToken()).toBe(nextToken);
    expect(snippets[1]).toContain(`${nextToken}|${oldToken}`);
    expect(snippets[2]).toContain(`^(${nextToken})$`);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: nextToken });
  });

  it("refuses plans that do not use a shared-header edge provider", async () => {
    const deps = await makeDeps(true);
    await expect(
      rotateEdgeOriginToken(deps, bunnyPlan("cloudflare"), {
        resourceId: "55",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("stages pending next token so non-interactive refuse -> --approve <hash> rerun succeeds with the same hash", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-edge-rotate-approve-"));
    tempDirs.push(root);
    let approvedHash: string | undefined;
    const seenHashes: string[] = [];
    const handler = new ScriptedApprovalHandler((req: ApprovalRequest) => {
      if (req.planHash !== undefined) seenHashes.push(req.planHash);
      return approvedHash !== undefined && req.planHash === approvedHash;
    });
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: handler,
      env: { BUNNYNET_API_KEY: API_KEY },
    });
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    await ensureDeployKey(deps.paths, deps.redactor);

    const plan = bunnyPlan("bunny");
    const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const bunny = fakeBunnyApi({ initialToken: initial.current });
    const snippets: string[] = [];

    // First run (non-interactive): refuses approval, leaves generated_values.json untouched,
    // and stages the pending next token in .edge-origin-token.next.
    await expect(
      rotateEdgeOriginToken(deps, plan, {
        resourceId: "55",
        fetch: bunny.fetch,
        remote: fakeRemote(bunny.events, snippets),
        randomBytes: () => Buffer.alloc(32, 0x22),
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });

    expect(seenHashes).toHaveLength(1);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: initial.current });
    expect(existsSync(nextEdgeOriginTokenFile(deps))).toBe(true);

    // Second run with --approve <hash> and DIFFERENT randomBytes (0x33): MUST reuse staged 0x22,
    // produce the exact same hash, succeed, and delete .edge-origin-token.next on finish.
    approvedHash = seenHashes[0];
    const result = await rotateEdgeOriginToken(deps, plan, {
      resourceId: "55",
      fetch: bunny.fetch,
      remote: fakeRemote(bunny.events, snippets),
      randomBytes: () => Buffer.alloc(32, 0x33),
    });

    const expectedNext = "22".repeat(32);
    expect(result.rotated).toBe(true);
    expect(result.edgePlanHash).toBe(approvedHash);
    expect(bunny.getCurrentToken()).toBe(expectedNext);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: expectedNext });
    expect(existsSync(nextEdgeOriginTokenFile(deps))).toBe(false);
  });

  it.each([
    [
      "caddy",
      "/srv/edge/tls/shop/origin-token.caddy",
      "docker compose -p opscrew-edge -f /srv/edge/compose.yaml exec -T caddy curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load < /dev/null",
    ],
    [
      "nginx",
      "/srv/edge/tls/shop/origin-token.conf",
      "docker compose -p opscrew-edge -f /srv/edge/compose.yaml exec -T nginx sh -c 'nginx -t -q && nginx -s reload' < /dev/null",
    ],
    [
      "openlitespeed",
      "/srv/edge/tls/shop/origin-token.conf",
      `docker compose -p opscrew-edge -f /srv/edge/compose.yaml exec -T openlitespeed ${OPENLITESPEED_COMMAND.reload} < /dev/null`,
    ],
  ] as const)(
    "takes /srv/edge/.lock (flock 9) and runs the exact reload command for %s",
    async (proxy, expectedPath, expectedReload) => {
      const deps = await makeDeps(true);
      const plan = bunnyPlan("bunny", proxy);
      const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
      const bunny = fakeBunnyApi({ initialToken: initial.current });
      const commands: string[] = [];

      const result = await rotateEdgeOriginToken(deps, plan, {
        resourceId: "55",
        fetch: bunny.fetch,
        remote: (host) => ({
          host,
          async run(command) {
            commands.push(command);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
        randomBytes: () => Buffer.alloc(32, 0x22),
      });

      expect(result.proxy).toBe(proxy);
      expect(result.serverPath).toBe(expectedPath);
      expect(commands).toHaveLength(2);
      for (const command of commands) {
        expect(command).toContain("flock 9");
        expect(command).toContain("9> '/srv/edge/.lock'");
        expect(command).toContain(expectedPath);
        expect(command).toContain(expectedReload);
        expect(command).not.toContain("[object Object]");
      }
    },
  );

  it("reads bunny_pullzone_id via infrastructureOutputs through projectEngine (preserving PATH and TF_ENCRYPTION)", async () => {
    const deps = await makeDeps(true, { PATH: process.env.PATH ?? "/usr/bin" });
    const plan = bunnyPlan("bunny");
    await writeFakeState(deps.paths);
    await ensureStatePassphrase(deps.paths);
    let outputEnv: Record<string, string | undefined> | undefined;
    const engine = new FakeEngine({ outputs: { bunny_pullzone_id: "55" } });
    engine.output = async (_dir?: string, opts?: { env?: Record<string, string | undefined> }) => {
      engine.calls.push("output");
      outputEnv = opts?.env;
      return engine.outputs;
    };
    const initial = await ensureEdgeOriginToken(deps, () => Buffer.alloc(32, 0x11));
    const bunny = fakeBunnyApi({ initialToken: initial.current });
    const snippets: string[] = [];

    const result = await rotateEdgeOriginToken(deps, plan, {
      fetch: bunny.fetch,
      remote: fakeRemote(bunny.events, snippets),
      services: { engine: async () => engine },
      randomBytes: () => Buffer.alloc(32, 0x22),
    });

    expect(result.rotated).toBe(true);
    expect(engine.calls).toContain("output");
    // projectEngine populates PATH and TF_ENCRYPTION (not bypassed by a minimal engineEnv).
    expect(outputEnv?.PATH).toBeTruthy();
    expect(outputEnv?.TF_ENCRYPTION).toContain("pbkdf2");
    expect(bunny.getCurrentToken()).toBe("22".repeat(32));
  });
});
