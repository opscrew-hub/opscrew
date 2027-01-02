import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHold, Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { ServerBusyError } from "../benchmark/refusal";
import type { MoveShell } from "../move/shells";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import { testPlan } from "../testing";
import {
  HeldByOtherError,
  type Holder,
  heldByNamed,
  heldSince,
  releaseHold,
  requireAppFolder,
  stoppedBy,
  takeHold,
} from "./app-hold";

const AT = "2026-12-23T10:00:00.000Z";
const LATER = "2026-12-23T11:00:00.000Z";
const promotion: Holder = { by: "promotion", what: "db", again: "opscrew db promote" };
const move: Holder = { by: "move", what: "cloudflare", again: "opscrew cloudflare move --finish" };
const deps = { redactor: new Redactor() };
const plan = testPlan();

/** A server whose app's folder is a temporary one: the scripts run there under the real `sh`. */
function server() {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-app-hold-")).replace(/\\/g, "/");
  const state = { busy: false, silent: false, benchmark: "" };
  const shell = {
    name: "app",
    port: 22,
    remote: {
      host: "203.0.113.9",
      run: async (command: string, options?: { input?: string }) => {
        if (state.silent) return { exitCode: 255, stdout: "", stderr: "ssh 203.0.113.9: timeout" };
        if (command.includes("benchmark-running")) {
          return { exitCode: 0, stdout: state.benchmark, stderr: "" };
        }
        const script = [
          `flock() { ${state.busy ? "false" : "true"}; }`,
          `docker() { echo "$*" >> docker.log; case "$*" in *broken*) return 1 ;; esac; }`,
          (options?.input ?? "").replace(/^cd .*$/m, `cd '${dir}'`),
        ].join("\n");
        const run = spawnSync("sh", ["-s"], { encoding: "utf8", input: script });
        return { exitCode: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
      },
    },
  } as unknown as MoveShell;
  const read = (file: string) =>
    existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : undefined;
  return {
    shell,
    state,
    read,
    held: () => read(".snapshots/.held"),
    write: (file: string, text: string) => writeFileSync(join(dir, file), text),
    left: () => [...readdirSync(dir), ...readdirSync(join(dir, ".snapshots"))].sort(),
  };
}

describe.skipIf(!SH_AVAILABLE)("an operation's hold of the app", () => {
  it("is written once, taken on by the same operation, and removed", async () => {
    const s = server();
    expect(await takeHold(deps, s.shell, plan, promotion, { since: AT, flags: "" })).toBe("new");
    expect(s.held()).toBe(`promotion db:${AT}\n`);
    expect(parseHold(s.held() ?? "")).toEqual({ by: "promotion", id: `db:${AT}` });
    // No half-written file is left, and the app doesn't count as stopped.
    expect(s.left()).toEqual([".held", ".snapshots", ".start.lock"]);

    expect(await takeHold(deps, s.shell, plan, promotion, { since: LATER, flags: "" })).toBe(
      "ours",
    );
    expect(s.held()).toBe(`promotion db:${AT}\n`);
    // Only the hold this run took goes when it asks for that one.
    expect(await heldSince(s.shell, plan, promotion)).toBe(AT);
    expect(await heldSince(s.shell, plan, { ...promotion, what: "db2" })).toBeUndefined();
    // A server that doesn't answer never counts as one without a hold.
    s.state.silent = true;
    await expect(heldSince(s.shell, plan, promotion)).rejects.toThrow("Could not read");
    s.state.silent = false;
    await releaseHold(deps, s.shell, plan, promotion, { since: LATER });
    expect(s.held()).toBe(`promotion db:${AT}\n`);
    await releaseHold(deps, s.shell, plan, promotion);
    expect(s.held()).toBeUndefined();
    await releaseHold(deps, s.shell, plan, promotion);
  });

  it("is read with the run that took it, for a rotation with a name (#775)", async () => {
    const s = server();
    const read = (name: "edge-origin-token" | "access-token" = "edge-origin-token") =>
      heldByNamed(s.shell, plan, name, `opscrew rotate ${name}`);
    expect(await read()).toBeUndefined();
    const run = (id: string): Holder => ({
      by: "rotation",
      what: `edge-origin-token:${id}`,
      again: "opscrew rotate edge-origin-token",
    });
    await takeHold(deps, s.shell, plan, run("aa11"), { since: "", flags: "" });
    expect(s.held()).toBe("rotation edge-origin-token:aa11\n");
    expect(await read()).toEqual({ run: "aa11" });
    expect(await read("access-token")).toBeUndefined();
    // Another run of it neither takes nor ends it.
    const error = await takeHold(deps, s.shell, plan, run("bb22"), { since: "", flags: "" }).catch(
      (thrown: unknown) => thrown as HeldByOtherError,
    );
    expect(error).toMatchObject({
      hint: "Finish it on the computer that began it with `opscrew rotate edge-origin-token`. Then try again.",
    });
    await releaseHold(deps, s.shell, plan, run("bb22"));
    expect(await read()).toEqual({ run: "aa11" });
    await releaseHold(deps, s.shell, plan, run("aa11"));
    // One that doesn't say its run.
    s.write(".snapshots/.held", "rotation edge-origin-token\n");
    expect(await read()).toEqual({});
  });

  it("needs the app's folder, which its first deploy makes (#775)", async () => {
    const at = { paths: { root: tmpdir(), environment: "prod" } } as Parameters<
      typeof requireAppFolder
    >[0];
    const seen: string[] = [];
    const test = (there: boolean, silent = false) => {
      const s = server();
      s.state.silent = silent;
      const { run } = s.shell.remote;
      const remote = {
        ...s.shell.remote,
        run: async (command: string, options?: { input?: string }) => {
          const input = options?.input ?? "";
          seen.push(input);
          // The server's own folder of the app, or none.
          return run(command, { input: there ? input.replace(/-d \S+/, "-d .") : input });
        },
      } as typeof s.shell.remote;
      return requireAppFolder(at, { ...s.shell, remote }, plan, "opscrew rotate access-token");
    };
    await test(true);
    await expect(test(false)).rejects.toThrow("shop was never deployed");
    await expect(test(true, true)).rejects.toThrow("Could not look for the app's folder");
    expect(seen[0]).toContain("[ -d /srv/apps/shop ]");
  });

  it("is one rotation's by its whole hash, as its rotate.sh writes it (#775)", async () => {
    const s = server();
    const rotation: Holder = { by: "rotation", what: "ab".repeat(32), again: "opscrew rotate db" };
    const options = { since: "", flags: "" };
    const gone = {
      test: "[ -f finished ]",
      message: "This rotation finished.",
      hint: "Go forward.",
    };
    const refuseNew = { ...options, refuseNew: gone };
    expect(await takeHold(deps, s.shell, plan, rotation, refuseNew)).toBe("new");
    expect(s.held()).toBe(`rotation ${rotation.what}\n`);
    s.write("finished", "");
    // The test refuses only a new hold.
    expect(await takeHold(deps, s.shell, plan, rotation, refuseNew)).toBe("ours");
    // Unless it asks about its own too.
    const kept = { ...options, refuseNew: { ...gone, kept: true as const } };
    await expect(takeHold(deps, s.shell, plan, rotation, kept)).rejects.toThrow("finished");
    expect(s.held()).toBe(`rotation ${rotation.what}\n`);

    const other = { ...rotation, what: "ab".repeat(31) };
    const refusal = await takeHold(deps, s.shell, plan, other, options).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HeldByOtherError);
    expect((refusal as HeldByOtherError).hint).toContain("opscrew rotate <name> --undo");
    await releaseHold(deps, s.shell, plan, other);
    expect(s.held()).toBe(`rotation ${rotation.what}\n`);
    await releaseHold(deps, s.shell, plan, rotation);
    expect(s.held()).toBeUndefined();
    await expect(takeHold(deps, s.shell, plan, rotation, refuseNew)).rejects.toThrow(
      "This rotation finished.",
    );
    expect(s.held()).toBeUndefined();
  });

  it("leaves every other hold as it is, and says whose it is and how it ends", async () => {
    for (const [line, who, end] of [
      ["", "A restore", "--env staging"],
      ["rotation 3f2a\n", "A credential rotation", "--env staging"],
      [`promotion db2:${AT}\n`, "A database promotion", "--env staging"],
      [`move cloudflare:${AT}\n`, "A move of the app", "--env staging"],
      ["something new\n", "Something this version of OpsCrew doesn't know", "Update OpsCrew"],
    ] as const) {
      const s = server();
      await takeHold(deps, s.shell, plan, promotion, { since: AT, flags: "" });
      s.write(".snapshots/.held", line);
      const error = await takeHold(deps, s.shell, plan, promotion, {
        since: AT,
        flags: " --env staging",
        stopped: true,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HeldByOtherError);
      expect((error as HeldByOtherError).message).toBe(`${who} holds the app on the app's server`);
      expect((error as HeldByOtherError).hint).toContain(end);
      await releaseHold(deps, s.shell, plan, promotion, { start: ["mailer"], runs: true });
      expect(s.held()).toBe(line);
      expect(s.read(".stopped")).toBeUndefined();
      expect(s.read("docker.log")).toBeUndefined();
    }
  });

  it("is not taken for a move of an app closed for maintenance, and is for a promotion (107)", async () => {
    const s = server();
    await takeHold(deps, s.shell, plan, promotion, { since: AT, flags: "" });
    await releaseHold(deps, s.shell, plan, promotion);
    s.write(".maintenance", "{}");
    const asked = { since: AT, flags: " --env staging", refuseClosed: "move it" };
    await expect(takeHold(deps, s.shell, plan, move, asked)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("OpsCrew does not move it meanwhile"),
      hint: expect.stringContaining("opscrew maintenance off --env staging"),
    });
    expect(s.held()).toBeUndefined();
    expect(await takeHold(deps, s.shell, plan, promotion, { since: AT, flags: "" })).toBe("new");
  });

  it("says so when a benchmark has the app's lock", async () => {
    const s = server();
    s.state.busy = true;
    s.state.benchmark = "running 0123456789ab 1798113600\n";
    const error = await takeHold(deps, s.shell, plan, promotion, {
      since: AT,
      flags: " --env staging",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ServerBusyError);
    expect((error as ServerBusyError).message).toBe(
      "Could not hold the app on the app's server: a benchmark is at work there",
    );
    expect((error as ServerBusyError).running).toMatchObject({ runId: "0123456789ab" });
    expect((error as ServerBusyError).hint).toContain(
      "`opscrew benchmark --stop 0123456789ab --env staging`",
    );
    s.state.benchmark = "";
    await expect(
      takeHold(deps, s.shell, plan, promotion, { since: AT, flags: "" }),
    ).rejects.toBeInstanceOf(HeldByOtherError);
  });

  it("marks the app as stopped, which a hold that ends leaves unless the app runs", async () => {
    const s = server();
    await takeHold(deps, s.shell, plan, move, { since: AT, flags: "", stopped: true });
    expect(JSON.parse(s.read(".stopped") ?? "")).toEqual({
      stoppedAt: "2026-12-23T10:00:00Z",
      runId: "move-cloudflare",
    });
    await releaseHold(deps, s.shell, plan, move);
    expect(s.held()).toBeUndefined();
    expect(s.read(".stopped")).toBeDefined();
    await releaseHold(deps, s.shell, plan, move, { runs: true });
    expect(s.read(".stopped")).toBeUndefined();

    // The marker of `opscrew stop` is the user's.
    const own = '{"stoppedAt":"2026-12-01T00:00:00Z","runId":"local-1"}\n';
    s.write(".stopped", own);
    await takeHold(deps, s.shell, plan, move, { since: AT, flags: "", stopped: true });
    await releaseHold(deps, s.shell, plan, move, { runs: true });
    expect(s.read(".stopped")).toBe(own);
  });

  it("leaves the marker with a hold that began at another time", async () => {
    const s = server();
    await takeHold(deps, s.shell, plan, promotion, { since: LATER, flags: "", stopped: true });
    await releaseHold(deps, s.shell, plan, promotion, { since: AT, runs: true });
    expect(s.held()).toBe(`promotion db:${LATER}\n`);
    expect(s.read(".stopped")).toContain('"promotion-db"');
    await releaseHold(deps, s.shell, plan, promotion, { since: LATER, runs: true });
    expect(s.held()).toBeUndefined();
    expect(s.read(".stopped")).toBeUndefined();
  });

  it("marks the app as stopped for a database with a long name, too", async () => {
    const long = (end: string): Holder => ({ ...promotion, what: `${"d".repeat(62)}${end}` });
    const s = server();
    await takeHold(deps, s.shell, plan, long("a"), { since: AT, flags: "", stopped: true });
    const { runId } = JSON.parse(s.read(".stopped") ?? "");
    expect(runId).toBe(stoppedBy(long("a")));
    expect(runId.length).toBeLessThanOrEqual(64);
    expect(runId).not.toBe(stoppedBy(long("b")));
    await releaseHold(deps, s.shell, plan, long("a"), { runs: true });
    expect(s.held()).toBeUndefined();
    expect(s.read(".stopped")).toBeUndefined();
  });

  it("starts services under the hold, names those that don't start, and ends it all the same", async () => {
    const s = server();
    await takeHold(deps, s.shell, plan, move, { since: AT, flags: "" });
    const start = ["app", "broken"];
    expect(await releaseHold(deps, s.shell, plan, move, { start })).toEqual(["broken"]);
    expect(s.read("docker.log")).toBe("compose start app\ncompose start broken\n");
    expect(s.held()).toBeUndefined();
    expect(await releaseHold(deps, s.shell, plan, move, { start })).toEqual([]);
  });

  it("changes nothing while the start lock is taken or the server is silent, whose address it never shows", async () => {
    const s = server();
    await takeHold(deps, s.shell, plan, move, { since: AT, flags: "" });
    s.state.busy = true;
    await expect(releaseHold(deps, s.shell, plan, move)).rejects.toBeInstanceOf(HeldByOtherError);
    await expect(
      takeHold(deps, s.shell, plan, move, { since: AT, flags: "" }),
    ).rejects.toMatchObject({
      message:
        "Could not hold the app on the app's server: a deploy, a snapshot or the autoscaler is at work there",
    });
    expect(s.held()).toBe(`move cloudflare:${AT}\n`);

    s.state.silent = true;
    const asked = { since: AT, flags: "" };
    expect(await takeHold(deps, s.shell, plan, move, { ...asked, maySilent: true })).toBe("silent");
    await expect(takeHold(deps, s.shell, plan, move, asked)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: "Could not hold the app on the app's server: ssh the app's server: timeout",
    });
  });
});
