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
      ["game-server-linuxgsm-console", true],
      ["game-server-linuxgsm-single-app", true],
    ]);
  });

  it("blocks invalid serverScript, unallowed aptPackages, attach console, and shared servers", () => {
    const results = evaluateGameServerPolicies({
      app: { name: "arma", env: [] },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        shares: { firstAppDir: "../other", firstApp: "other" },
      },
      deploy: { strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "../bad", aptPackages: ["evil-pkg"] },
        agent: { enabled: false, console: "attach" },
      },
    } as never);
    expect(results.map((r) => [r.policyId, r.passed])).toEqual([
      ["game-server-linuxgsm-script-valid", false],
      ["game-server-linuxgsm-apt-allowlist", false],
      ["game-server-linuxgsm-console", false],
      ["game-server-linuxgsm-single-app", false],
    ]);
  });
});
