import { describe, expect, it } from "vitest";
import type { NativeHost } from "../provision/__fixtures__/native-servers";
import { GAME_UNIT, nativeWorld } from "./__fixtures__/native";
import { APP_HOST, DATA_HOST } from "./__fixtures__/split";
import { componentStatusReport } from "./run";

describe("status of a native game with its database on another server (093)", () => {
  it.each([
    ["hetzner", "armarserver", "PostgreSQL (db)"],
    ["own", "mcserver", "MariaDB (mysql)"],
  ] as const)(
    "shows the game on its host, the database on data and the links (%s, %s)",
    async (host: NativeHost, game, database) => {
      const w = await nativeWorld({ host, game });
      const report = await componentStatusReport(w.deps, w.plan, {
        services: { remote: w.remote },
        network: w.network,
      });
      const text = report.lines.join("\n");
      expect(text).toContain(`Components on server app:\n  LinuxGSM (${GAME_UNIT}): running`);
      expect(text).toContain(`Components on server data:\n  ${database}: running`);
      expect(text).toContain("  app to data: up, last handshake 5 seconds ago, round trip 0.8 ms");
      expect(text).toContain("  data to app: up, last handshake 10 seconds ago");
      for (const secret of w.secrets) expect(JSON.stringify(report)).not.toContain(secret);
    },
  );

  it("reads only this game's unit and this app's containers, whatever else runs there (094)", async () => {
    const w = await nativeWorld();
    const data = w.servers[DATA_HOST];
    // Docker answers every name it has: a second game's database is on the same server.
    if (data !== undefined) data.ps += "survival-db-1|exited\n";
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    expect(report.lines.join("\n")).toContain("PostgreSQL (db): running");
    expect(report.lines.join("\n")).not.toContain("survival");
    const units = w.commands
      .filter((c) => c.host === APP_HOST)
      .flatMap((c) => c.command.match(/opscrew-gamesrv-[a-z0-9-]+\.service/g) ?? []);
    expect([...new Set(units)]).toEqual([GAME_UNIT]);
    expect(
      w.commands.some((c) => c.host === DATA_HOST && c.command.includes("opscrew-gamesrv-")),
    ).toBe(false);
  });

  it("says that the game stopped, and still shows the database", async () => {
    const w = await nativeWorld();
    const app = w.servers[APP_HOST];
    if (app !== undefined) {
      app.other = (command) =>
        command.includes(GAME_UNIT) ? { exitCode: 1, stdout: "", stderr: "" } : undefined;
    }
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    const text = report.lines.join("\n");
    expect(text).not.toContain(`LinuxGSM (${GAME_UNIT}): running`);
    expect(text).toContain("PostgreSQL (db): running");
  });
});
