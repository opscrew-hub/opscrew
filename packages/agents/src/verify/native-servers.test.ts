import { describe, expect, it } from "vitest";
import { GAME_SERVICES, type NativeHost } from "../provision/__fixtures__/native-servers";
import { GAME_UNIT, nativeWorld } from "../status/__fixtures__/native";
import { APP_HOST, DATA_HOST } from "../status/__fixtures__/split";
import { appProcessCheck } from "./process";
import { serverChecks } from "./servers";

describe("verify of a native game with its database on another server (093)", () => {
  it.each([
    ["hetzner", "armarserver"],
    ["own", "mcserver"],
  ] as const)(
    "checks the game's unit on the game host and names each server (%s, %s)",
    async (host: NativeHost, game) => {
      const w = await nativeWorld({ host, game });
      const unit = await appProcessCheck(w.remote(APP_HOST), w.plan);
      expect(unit).toMatchObject({ id: "app-running", status: "pass" });
      expect(unit.message).toContain(`${GAME_UNIT} is active`);
      expect(w.commands.every((c) => c.host === APP_HOST)).toBe(true);

      const checks = await serverChecks(w.deps, w.plan, {
        remote: w.remote,
        network: w.network,
        flag: "",
      });
      expect(checks.map((c) => `${c.id}: ${c.status}`)).toEqual([
        "server-app-reachable: pass",
        "server-data-reachable: pass",
        `server-data-${GAME_SERVICES[game].name}-published: pass`,
        "link-app-data: pass",
        "link-data-app: pass",
      ]);
      for (const secret of w.secrets) expect(JSON.stringify(checks)).not.toContain(secret);
    },
  );

  it("fails a database published anywhere but on the private address, naming server data", async () => {
    const w = await nativeWorld();
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.ports = "db|0.0.0.0:5432->5432/tcp\n";
    const checks = await serverChecks(w.deps, w.plan, {
      remote: w.remote,
      network: w.network,
      flag: "",
    });
    const published = checks.find((c) => c.id === "server-data-db-published");
    expect(published?.status).toBe("fail");
    expect(published?.message).toContain("PostgreSQL (db) on server data is not published");
  });
});
