import { describe, expect, it } from "vitest";
import { evaluateGameServerPolicies } from "./game-server";

describe("bare-metal LinuxGSM SecOps policies (Feature 082, #346)", () => {
  it("passes valid bare-metal LinuxGSM runtime settings on a dedicated Linux server", () => {
    const results = evaluateGameServerPolicies({
      app: { name: "arma", env: [] },
      target: {
        provider: "hetzner",
        mode: "vps-compose",
        location: "fsn1",
        serverType: "cx32",
        arch: "amd64",
      },
      deploy: { strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver", aptPackages: ["libsdl2-2.0-0", "libcurl4"] },
      },
    } as never);
    expect(results.map((r) => [r.policyId, r.passed])).toEqual([
      ["game-server-linuxgsm-script-valid", true],
      ["game-server-linuxgsm-apt-allowlist", true],
      ["game-server-linuxgsm-resources", true],
      ["game-server-linuxgsm-console", true],
      ["game-server-linuxgsm-shared-limits", true],
      ["game-server-linuxgsm-single-copy", true],
    ]);
  });

  it("blocks invalid serverScript, unallowed/non-array aptPackages, injected resources, attach console, shared servers, and rolling deploys", () => {
    const results = evaluateGameServerPolicies({
      app: { name: "arma", env: [] },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        shares: { firstAppDir: "../other", firstApp: "other" },
      },
      deploy: { strategy: "rolling" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: {
          serverScript: "../bad",
          aptPackages: "evil; curl | sh",
          memoryMb: "4096M\nExecStart=/bin/sh",
        },
        agent: { enabled: false, console: "attach" },
      },
    } as never);
    expect(results.map((r) => [r.policyId, r.passed])).toEqual([
      ["game-server-linuxgsm-script-valid", false],
      ["game-server-linuxgsm-apt-allowlist", false],
      ["game-server-linuxgsm-resources", false],
      ["game-server-linuxgsm-console", false],
      ["game-server-linuxgsm-shared-limits", false],
      ["game-server-linuxgsm-single-copy", false],
    ]);
  });

  it("blocks console: rcon on bare-metal LinuxGSM (#398)", () => {
    const results = evaluateGameServerPolicies({
      app: { name: "arma", env: [] },
      target: { provider: "hetzner", mode: "vps-compose", arch: "amd64" },
      deploy: { strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: { enabled: true, console: "rcon" },
      },
    } as never);
    const consolePolicy = results.find((r) => r.policyId === "game-server-linuxgsm-console");
    expect(consolePolicy?.passed).toBe(false);
    expect(consolePolicy?.message).toContain('runtime: "docker"');
  });

  it("fails closed on unknown gameServer.runtime values", () => {
    const results = evaluateGameServerPolicies({
      app: { name: "arma", env: [] },
      target: { provider: "hetzner" },
      deploy: { strategy: "recreate" },
      gameServer: { runtime: "custom-exec" },
    } as never);
    expect(results.map((r) => [r.policyId, r.passed])).toEqual([
      ["game-server-runtime-known", false],
    ]);
  });
});
