import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebProcessPlan, testPlan } from "../__fixtures__/plans";
import { serviceSpec } from "../catalog";
import { nativePlan, nativeServersPlan } from "../workflow/__fixtures__/native-servers";
import { publishedOnNetwork, renderCompose, renderServerCompose } from "./index";
import {
  hasRemoteServices,
  NATIVE_GAME_LOOPBACK,
  nativeLocalServices,
  nativeRemoteServices,
} from "./linuxgsm";

describe("the services a native game reaches on other servers (093)", () => {
  it("names PostgreSQL on data with its private address and port", () => {
    const plan = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    expect(nativeRemoteServices(plan)).toEqual([
      { service: "db", server: "data", address: "10.200.4.2", port: 5432 },
    ]);
    expect(hasRemoteServices(plan)).toBe(true);
  });

  it("names MariaDB on data for the other launcher", () => {
    const plan = nativeServersPlan({ host: "own", game: "mcserver" });
    expect(nativeRemoteServices(plan)).toEqual([
      { service: "mysql", server: "data", address: "10.200.4.2", port: 3306 },
    ]);
  });

  it("gives the pooler's port when PostgreSQL has one", () => {
    const plan = nativeServersPlan({ host: "own", game: "armarserver", pooler: true });
    expect(nativeRemoteServices(plan)).toEqual([
      { service: "db", server: "data", address: "10.200.4.2", port: 6432 },
    ]);
  });

  it("gives the tailnet address on a mesh-only network", () => {
    const plan = nativeServersPlan({ host: "own", game: "armarserver", meshOnly: true });
    expect(nativeRemoteServices(plan)).toEqual([
      { service: "db", server: "data", address: "100.64.0.11", port: 5432 },
    ]);
  });

  it("leaves out the game host's services", () => {
    const both = nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true });
    expect(nativeRemoteServices(both).map((s) => s.service)).toEqual(["db"]);
    expect(hasRemoteServices(nativePlan("own", { postgres: true }))).toBe(false);
    expect(nativeRemoteServices(nativePlan("own"))).toEqual([]);
  });
});

describe("the services a native game reaches on its own host (#423)", () => {
  const valkeyEntry = () => {
    const spec = serviceSpec("valkey");
    return {
      name: "cache",
      kind: "valkey" as const,
      version: spec.defaultVersion,
      memoryMb: spec.memory.defaultMb,
      enabled: true,
      options: { mode: "cache" as const },
      reason: "The game uses it.",
      licence: spec.licence.id,
    };
  };

  it("publishes supporting services on 127.0.0.1 only for a native LinuxGSM host", () => {
    for (const host of ["own", "hetzner"] as const) {
      const base = nativePlan(host, { postgres: true });
      const plan = DeployPlanSchema.parse({
        ...base,
        services: [...base.services, valkeyEntry()],
      });
      expect(nativeLocalServices(plan)).toEqual([
        { service: "db", address: NATIVE_GAME_LOOPBACK, port: 5432 },
        { service: "cache", address: NATIVE_GAME_LOOPBACK, port: 6379 },
      ]);
      const services = parse(renderCompose(plan).content).services;
      expect(services.db.ports).toEqual(["127.0.0.1:5432:5432"]);
      expect(services.cache.ports).toEqual(["127.0.0.1:6379:6379"]);
      expect(publishedOnNetwork(plan, "app")).toEqual([]);
      const allPorts = [...(services.db.ports as string[]), ...(services.cache.ports as string[])];
      for (const mapping of allPorts) {
        expect(mapping.startsWith("127.0.0.1:")).toBe(true);
        expect(mapping).not.toContain("0.0.0.0");
      }
    }
  });

  it("publishes only PgBouncer on 127.0.0.1:6432 and leaves raw Postgres internal when pooled", () => {
    const base = nativePlan("own", { postgres: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((service) =>
        service.kind === "postgres"
          ? { ...service, options: { logins: "separate", pooler: "pgbouncer" } }
          : service,
      ),
    });
    expect(nativeLocalServices(plan)).toEqual([
      { service: "db", address: "127.0.0.1", port: 6432 },
    ]);
    const services = parse(renderCompose(plan).content).services;
    expect(services.db.ports).toBeUndefined();
    expect(services["db-pooler"].ports).toEqual(["127.0.0.1:6432:6432"]);
    expect(publishedOnNetwork(plan, "app")).toEqual([]);
  });

  it("publishes only game-host services on 127.0.0.1 when another service runs on an extra server", () => {
    const plan = nativeServersPlan({
      host: "own",
      game: "armarserver",
      serviceOnGameHost: true,
    });
    expect(nativeLocalServices(plan)).toEqual([
      { service: "cache", address: "127.0.0.1", port: 6379 },
    ]);
    const appServices = parse(renderCompose(plan).content).services;
    expect(appServices.cache.ports).toEqual(["127.0.0.1:6379:6379"]);
    const dataServices = parse(renderServerCompose(plan, "data").content).services;
    expect(dataServices.db.ports).toEqual(["10.200.4.2:5432:5432"]);
    expect(publishedOnNetwork(plan, "app")).toEqual([]);
    expect(publishedOnNetwork(plan, "data")).toEqual([
      { service: "db", port: 5432, address: "10.200.4.2" },
    ]);
  });

  it("keeps loopback alongside a private-network grant without putting 127.0.0.1 in publishedOnNetwork", () => {
    const base = nativeServersPlan({
      host: "own",
      game: "armarserver",
      serviceOnGameHost: true,
    });
    const plan = DeployPlanSchema.parse({
      ...base,
      network: {
        ...base.network,
        devices: [
          {
            name: "laptop",
            address: "10.200.4.10",
            publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            addedAt: "2026-10-11T10:00:00.000Z",
          },
        ],
        grants: [{ device: "laptop", service: "cache", access: "full" }],
      },
    });
    const appServices = parse(renderCompose(plan).content).services;
    expect(appServices.cache.ports).toEqual(["10.200.4.1:6379:6379", "127.0.0.1:6379:6379"]);
    expect(publishedOnNetwork(plan, "app")).toEqual([
      { service: "cache", port: 6379, address: "10.200.4.1" },
    ]);
  });

  it("refuses two services sharing a port on a native LinuxGSM host with a loopback hint, while keeping the vpn revoke hint for Docker grants", () => {
    const base = nativePlan("own", { postgres: true });
    const [db] = base.services;
    const plan = DeployPlanSchema.parse({
      ...base,
      services: [db, { ...db, name: "analytics" }],
    });
    expect(() => renderCompose(plan)).toThrow(/127\.0\.0\.1/);
    try {
      renderCompose(plan);
    } catch (error) {
      expect(String((error as { hint?: string }).hint ?? "")).not.toContain("opscrew vpn revoke");
    }

    const dockerBase = testPlan();
    const [dockerDb] = dockerBase.services;
    const dockerGranted = DeployPlanSchema.parse({
      ...dockerBase,
      services: [dockerDb, { ...dockerDb, name: "analytics" }],
      network: {
        range: "10.200.4.0/24",
        members: [
          {
            name: "app",
            address: "10.200.4.1",
            publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            port: 51820,
          },
        ],
        devices: [
          {
            name: "laptop",
            address: "10.200.4.10",
            publicKey: `${"B".repeat(42)}A=`,
            addedAt: "2026-10-11T10:00:00.000Z",
          },
        ],
        grants: [
          { device: "laptop", service: "db", access: "full" },
          { device: "laptop", service: "analytics", access: "full" },
        ],
      },
    });
    try {
      renderCompose(dockerGranted);
      expect.unreachable("expected port collision");
    } catch (error) {
      expect(String((error as { hint?: string }).hint ?? "")).toContain("opscrew vpn revoke");
    }
  });

  it("keeps single-host Docker plans byte-for-byte identical with no loopback ports", () => {
    const webDocker = testPlan();
    expect(nativeLocalServices(webDocker)).toEqual([]);
    expect(parse(renderCompose(webDocker).content).services.db.ports).toBeUndefined();

    const noWeb = noWebProcessPlan({ postgres: true });
    const dockerGame = DeployPlanSchema.parse({
      ...noWeb,
      app: { ...noWeb.app, publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game" }] },
      gameServer: { runtime: "docker" },
    });
    const omittedRuntime = DeployPlanSchema.parse({
      ...noWeb,
      app: { ...noWeb.app, publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game" }] },
      gameServer: {},
    });
    expect(nativeLocalServices(dockerGame)).toEqual([]);
    expect(nativeLocalServices(omittedRuntime)).toEqual([]);
    expect(renderCompose(dockerGame).content).toBe(renderCompose(omittedRuntime).content);
    expect(parse(renderCompose(dockerGame).content).services.db.ports).toBeUndefined();
    expect(renderCompose(dockerGame).content).not.toContain("127.0.0.1:5432");
  });
});
