import { describe, expect, it } from "vitest";
import { nativePlan, nativeServersPlan } from "../workflow/__fixtures__/native-servers";
import { hasRemoteServices, nativeRemoteServices } from "./linuxgsm";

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
