/** Which server a benchmark measures and what its look says (feature 106, T10601: FR-10601, FR-10618). */
import { inspectBenchmark } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { appHealthcheck } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hostingTestPlan } from "../hosting/__fixtures__/account";
import { localPlan } from "../localhost/__fixtures__/computer";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { recordOwnServer } from "../shared/server-record";
import { snapshotWorld, splitStagingPlan } from "../snapshot/__fixtures__/world";
import {
  BenchmarkTestServer,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  pagesTestPlan,
  portainerPlan,
  SERVER_IPV4,
  sitePlan,
  testPlan,
} from "../testing";
import { containersOf, factsOf, GB, MB, memoryOf } from "./__fixtures__/facts";
import {
  appsOnServer,
  benchmarkServer,
  describeFacts,
  noServerToMeasure,
  readBenchmarkFacts,
} from "./look";

/** A server whose login reaches Docker only through `sudo`, or itself. */
function shell(probe: string, seen: string[] = []) {
  return (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      seen.push(command);
      const stdout = `${command} ${options?.input ?? ""}`.includes("opscrew-host: privilege")
        ? `${probe}\n`
        : "";
      return { exitCode: 0, stdout, stderr: "", timedOut: false };
    },
  });
}

describe("the server to measure", () => {
  it.each<[string, DeployPlan, RegExp]>([
    ["this computer", localPlan(), /your own computer, which OpsCrew doesn't measure/],
    ["a Portainer", portainerPlan(), /your Portainer, which gives OpsCrew no login/],
    ["a hosting account", hostingTestPlan(), /shared hosting account/],
    ["a site at Cloudflare", sitePlan(), /site on Cloudflare's hosting/],
    ["a site at GitHub Pages", pagesTestPlan(), /site on GitHub Pages/],
  ])("refuses %s with the reason", (_name, plan, reason) => {
    const refusal = noServerToMeasure(plan, "app");
    expect(refusal?.message).toMatch(reason);
    expect(refusal?.message).toMatch(/Nothing was changed\.$/);
    expect(refusal?.hint).toBeTruthy();
  });

  it("takes a server OpsCrew created and the user's own", () => {
    expect(noServerToMeasure(testPlan(), "app")).toBeUndefined();
    expect(noServerToMeasure(ownPlan(), "app")).toBeUndefined();
  });

  it("logs in to a server OpsCrew created as its deploy user, which becomes root through Docker", async () => {
    const { deps } = await snapshotWorld(testPlan({ deployed: true }));
    const server = await benchmarkServer(deps, "app", { remote: shell("docker") });
    expect(server).toMatchObject({ name: "app", rootImage: SECOND_APP_ROOT_IMAGE });
    expect(server.remote.host).toBe(SERVER_IPV4);
  });

  it("measures an extra server by its name, and names them when there is none", async () => {
    const { deps } = await snapshotWorld(splitStagingPlan());
    const server = await benchmarkServer(deps, "data", { remote: shell("docker") });
    expect(server.name).toBe("data");
    await expect(benchmarkServer(deps, "cache", { remote: shell("docker") })).rejects.toMatchObject(
      { message: expect.stringMatching(/no server named cache/), hint: "It has: app and data." },
    );
  });

  it("measures the user's own server before the app has a plan", async () => {
    const deps = await createTestPhaseDeps({ runner: ownRunner() });
    await expect(benchmarkServer(deps)).rejects.toThrow(/no login to a server of yours/);
    await expect(benchmarkServer(deps, "data")).rejects.toThrow(/knows no server data/);
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "me",
      agent: true,
      hostKey: ED25519_FINGERPRINT,
    });
    const seen: string[] = [];
    const server = await benchmarkServer(deps, "app", { remote: shell("sudo", seen) });
    expect(server.plan).toBeUndefined();
    expect(server.rootImage).toBeUndefined();
    await server.docker.run("docker ps");
    expect(seen.at(-1)).toBe("sudo -n sh -c 'docker ps'");
  });

  it("records that it read, without the server's address", async () => {
    const { deps } = await snapshotWorld(testPlan({ deployed: true }));
    const server = await benchmarkServer(deps, "app", { remote: shell("docker") });
    await expect(readBenchmarkFacts(deps, server)).rejects.toThrow(/could not read the server's/);
    const shown = JSON.stringify(deps.audit.entries) + deps.reporter.text();
    expect(shown).toContain("read the server for a benchmark");
    expect(shown).not.toContain(SERVER_IPV4);
  });
});

describe("the health check OpsCrew renders for an app", () => {
  it.each(["node", "bun", "deno", "python", "ruby", "php", "wget", "bash"] as const)(
    "gives the web address of another app there: %s",
    async (probe) => {
      const base = testPlan();
      const plan = { ...base, app: { ...base.app, build: { ...base.app.build, probe } } };
      const check = appHealthcheck(plan as DeployPlan) as { test: string[] };
      const server = new BenchmarkTestServer();
      server.look = {
        apps: "blog",
        containers: JSON.stringify({
          project: "blog",
          service: "app",
          benchmark: "",
          image: "ghcr.io/acme/blog",
          memory: 0,
          health: "healthy",
          // Compose reads `$$` as one `$`.
          test: check.test.map((word) => word.replaceAll("$$", "$")),
          port: ["3000", null],
        }),
      };
      const facts = await inspectBenchmark(server.remote("x"));
      expect(facts.containers[0]?.healthUrl).toBe("http://127.0.0.1:3000/api/health");
    },
  );
});

describe("what the look says", () => {
  it("tells the hardware, the load and the counters in plain words", () => {
    const facts = factsOf({
      containers: [...containersOf("shop"), ...containersOf("mine")],
      apps: ["shop"],
      games: ["opscrew-gamesrv-arena.service"],
    });
    expect(appsOnServer(facts)).toEqual(["arena", "mine", "shop"]);
    expect(describeFacts(facts)).toEqual([
      "CPU: AMD EPYC-Rome Processor, 2 cores, a virtual server (kvm).",
      "Memory: 3.7 GB, of which 2.9 GB is free for programs.",
      "Swap: none.",
      "Disk: 30.0 GB free.",
      "Load: 0.40 on 2 cores; in the last minute programs waited for the CPU 2.5 %, for memory 0.1 % and for the disk 0.8 % of the time.",
      "CPU time the host gave to others just now: 0.3 %.",
      "Network, since the last restart: 17 UDP packets dropped, 0 connections refused because a program's queue was full, 120 of 65536 tracked connections in use.",
      "Apps here: arena, mine and shop.",
    ]);
  });

  it("knows bare metal, one core and compressed swap", () => {
    const lines = describeFacts(
      factsOf({
        virtualization: "none",
        cpu: { model: "Intel N100", cores: 1 },
        memory: { ...memoryOf(2), swapBytes: GB, swapUsedBytes: 512 * MB, zram: true },
        disk: {
          totalBytes: 40 * GB,
          freeBytes: 30 * GB,
          data: { path: "/srv/data", totalBytes: 90 * GB, freeBytes: 80 * GB },
        },
      }),
    ).join("\n");
    expect(lines).toContain("1 core, a machine of its own (no virtual server)");
    expect(lines).toContain("1.0 GB (compressed memory, zram), of which 0.5 GB is in use");
    expect(lines).toContain("and 80.0 GB where the apps keep their data");
    expect(lines).toContain("Apps here: none.");
  });
});
