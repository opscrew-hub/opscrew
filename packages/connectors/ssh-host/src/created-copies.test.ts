// Feature 100 (T10020): the program on `app` that keeps the copies on created servers on the release
// and the settings `app` runs, in a real shell against the real command of each created server (ADR
// 0042, amendment of 2026-12-23, points 6, 10 and 11).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { BOOT } from "@opscrew/controllers/testing";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { CreatedFleet } from "./__fixtures__/created-fleet";
import { ShellHarness } from "./__fixtures__/shell-harness";
import { COPY_CONTROL_BUSY_EXIT } from "./copy-control";
import {
  CREATED_COPIES_SCRIPT,
  CREATED_ENDING_TEXT,
  CREATED_NOT_PREPARED_EXIT,
  renderCreatedCopiesScript,
  TUNNEL_DIR,
} from "./created-copies";
import { CREATED_COPY_FAILED_EXIT } from "./created-copy";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
/** Many short programs, which Windows starts slowly. */
const SLOW = 300_000;
const KEPT = "10.200.4.2";
const WEB_8 = "10.200.4.18";
const WEB_9 = "10.200.4.19";
/** A computer of the user's on the app's private network. */
const LAPTOP = "10.200.4.200";

function fleetOf(slots: Record<string, string>): CreatedFleet {
  const fleet = new CreatedFleet(slots);
  onTestFinished(() => fleet.dispose());
  return fleet;
}
/** Two web copies and a worker's, all on release 1. */
function running(slots: Record<string, string> = { "web-8": "app", "web-9": "app" }): CreatedFleet {
  const fleet = fleetOf(slots);
  fleet.release("1");
  for (const server of Object.values(fleet.servers)) server.h.write("/state/up", "c1\n");
  expect(fleet.run(["bring-all", "900"]).status).toBe(0);
  return fleet;
}
const digit = (fleet: CreatedFleet, name: string) => fleet.server(name).runs[0]?.at(-1);

describe.skipIf(!SH_OK)("after a deploy or a rotation", () => {
  it(
    "brings one copy after the other to the release and the settings, in place",
    () => {
      const fleet = running({ "web-8": "app", "web-9": "app", "job-8": "mailer" });
      const secret = fakeSecret("generic-password");
      fleet.release("2", `KEY=${secret}`);
      let result: unknown;
      const calls = fleet.calls(() => {
        result = fleet.run(["bring-all", "900"]);
      });
      const brought = (name: string) =>
        ["about", "load", "put", "use keep"].map((c) => `${name} ${c}`);
      expect(calls).toEqual([
        ...["web-8 about", "web-9 about", "job-8 about"],
        ...["web-8", "web-9", "job-8"].flatMap(brought),
      ]);
      expect(result).toEqual({
        status: 0,
        said: [
          "The copy on web-8 runs this release now.",
          "The copy on web-9 runs this release now.",
          "The worker mailer on job-8 runs this release now.",
        ],
      });
      expect(fleet.server("web-8").runs).toEqual([
        `localhost/opscrew/shop-web-8:${"2".repeat(64)}`,
        `KEY=${secret}`,
        `web-8 ${WEB_8}`,
      ]);
      // Only the new settings: the same image isn't sent again.
      fleet.release("2", "KEY=other");
      expect(fleet.calls(() => fleet.run(["bring-all", "900"]))).not.toContain("web-8 load");
      expect(fleet.server("job-8").runs[1]).toBe("KEY=other");
      expect(fleet.calls(() => expect(fleet.run(["bring-all"]).said).toEqual([]))).toEqual([
        "web-8 about",
        "web-9 about",
        "job-8 about",
      ]);
      // No value was ever an argument, and nothing on app holds one beside the set itself.
      expect(fleet.app.read("/state/arguments")).not.toContain(secret);
      const seen = fleet.app.read("/srv/apps/shop/.controllers/created.seen/web-8");
      expect(seen).toMatch(/^12 b{64} [0-9a-f]{64} -\n$/);
    },
    SLOW,
  );

  it(
    "takes a copy it can't bring out of the traffic, and ends a worker's jobs",
    () => {
      const fleet = running({ "web-8": "app", "web-9": "app", "job-8": "mailer" });
      fleet.release("2");
      fleet.server("web-9").is("broken");
      fleet.server("job-8").is("full");
      let result: { status: number | null; said: string[] } | undefined;
      const calls = fleet.calls(() => {
        result = fleet.run(["bring-all", "900"]);
      });
      expect(calls.slice(-2)).toEqual(["front: web-8", "job-8 worker-stop"]);
      expect(fleet.file("active-copies")).toBe("web-8\n");
      expect(result).toEqual({
        status: 1,
        said: [
          "The copy on web-8 runs this release now.",
          // OpsCrew's own words only: Docker's line quotes a setting.
          "warning: The copy on web-9 isn't on this release: The new version did not pass its health check on web-9. It gets no requests. app tries again every minute.",
          "warning: The worker mailer on job-8 isn't on this release: the image didn't get there. It takes no new job. app tries again every minute.",
        ],
      });
      // The controller's next run goes on, and says what became of each.
      fleet.server("web-9").is("broken", false);
      fleet.run(["round"]);
      expect(digit(fleet, "web-9")).toBe("2");
      expect(fleet.round).toMatchObject({ "web-8": "current", "web-9": "current" });
      expect(fleet.file("active-copies")).toBe("web-8\n");
    },
    SLOW,
  );

  it(
    "starts no copy again when sending it the image took the time that was left",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.release("2");
      const now = fleet.app.posix("/state/now");
      const later = `echo $(($(cat '${now}') + 95)) > '${now}.new'; mv '${now}.new' '${now}'\n`;
      fleet.app.write("/state/then-load.sh", later);
      const calls = fleet.calls(() => {
        expect(fleet.run(["bring-all", "110"]).said.join("\n")).toContain("no time left");
      });
      expect(calls).toContain("web-8 load");
      expect(calls).not.toContain("web-8 use keep");
      expect(digit(fleet, "web-8")).toBe("1");
      expect(fleet.file("active-copies")).toBe("");
      fleet.pass(110);
      expect(fleet.calls(() => fleet.run(["round"]))).not.toContain("web-8 load");
      expect(digit(fleet, "web-8")).toBe("2");
    },
    SLOW,
  );

  it(
    "takes the plan's deploy.healthTimeoutSeconds longer when the recipe has it (#621)",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.app.write(
        "/srv/apps/shop/.controllers/autoscale.json",
        `${JSON.stringify({ app: "shop", healthTimeoutSeconds: 300 }, null, 2)}\n`,
      );
      fleet.release("2");
      const now = fleet.app.posix("/state/now");
      const later = `echo $(($(cat '${now}') + 95)) > '${now}.new'; mv '${now}.new' '${now}'\n`;
      fleet.app.write("/state/then-load.sh", later);
      expect(fleet.run(["bring-all", "110"]).said.join("\n")).not.toContain("no time left");
      expect(digit(fleet, "web-8")).toBe("2");
    },
    SLOW,
  );

  it(
    "takes what there was no time for out of the traffic, and the next run goes on",
    () => {
      const fleet = running();
      fleet.release("2");
      expect(fleet.run(["bring-all", "10"]).said.join("\n")).toContain("no time left");
      expect(fleet.file("active-copies")).toBe("");
      fleet.run(["round"]);
      expect([digit(fleet, "web-8"), digit(fleet, "web-9")]).toEqual(["2", "2"]);
    },
    SLOW,
  );

  it(
    "never uses files of two releases, and never starts a copy that was stopped meanwhile",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.release("2");
      const set = fleet.app.posix("/srv/apps/shop/.controllers/created");
      fleet.app.write("/state/then-load.sh", `echo KEY=late > '${set}/app.env'\n`);
      expect(fleet.run(["bring-all", "900"]).said.join("\n")).toContain("files didn't get there");
      expect(digit(fleet, "web-8")).toBe("1");
      const up = fleet.server("web-8").h.posix("/state/up");
      fleet.app.write("/state/then-put.sh", `rm '${up}'\n`);
      expect(fleet.run(["bring-all", "900"])).toEqual({ status: 0, said: [] });
      expect(fleet.server("web-8").runs).toEqual([]);
    },
    SLOW,
  );

  it(
    "asks to keep a copy's server before it starts there again, and starts none on one that goes",
    () => {
      const fleet = running();
      const ctrl = fleet.app.posix("/srv/apps/shop/.controllers");
      const state = fleet.app.posix("/state");
      const wantedAtUse = () => fleet.app.read("/state/at-use")?.split("\n").slice(1, -2);
      // Its copy serves, but the controller's file doesn't name it.
      fleet.wanted("web-9 used");
      fleet.release("2");
      fleet.app.write("/state/then-use.sh", `cp '${ctrl}/pool.wanted' '${state}/at-use'\n`);
      expect(fleet.run(["bring-all", "900"]).status).toBe(0);
      expect(wantedAtUse()).toEqual(["web-9 used", "web-8 used"]);
      expect(fleet.file("pool.wanted")).toBe(fleet.app.read("/state/at-use"));

      // The program wrote that it leaves before it saw the name, or it was given up.
      const slots = fleet.file("pool.slots") ?? "";
      const goes = [
        [slots.replace("web-8 ready", "web-8 leaving"), "pool.slots"],
        [slots.replace("web-8 ready 12", "web-8 ready 99"), "pool.slots"],
        [fleet.file("pool.wanted")?.replace("web-8 used", "web-8 failed 12"), "pool.wanted"],
      ];
      for (const [i, [text, file]] of goes.entries()) {
        const before = fleet.file(file ?? "") ?? "";
        expect(text).not.toBe(before);
        fleet.active("web-8", "web-9");
        fleet.release(`${3 + i}`);
        fleet.app.write("/state/changed", text ?? "");
        fleet.app.write("/state/then-put.sh", `cp '${state}/changed' '${ctrl}/${file}'\n`);
        let said: string[] = [];
        const calls = fleet.calls(() => {
          said = fleet.run(["bring-all", "900"]).said;
        });
        expect(said.join("\n")).toContain("web-8 isn't on this release: its server is about to be");
        expect(calls).not.toContain("web-8 use keep");
        expect([digit(fleet, "web-8"), digit(fleet, "web-9")]).toEqual(["2", `${3 + i}`]);
        expect(fleet.file("active-copies")).toBe("web-9\n");
        fleet.app.write(`/srv/apps/shop/.controllers/${file}`, before);
      }
    },
    SLOW,
  );

  it(
    "starts copies while the controller hasn't said anything since app's last start, and says nothing for it",
    () => {
      const fleet = running({ "web-8": "app" });
      const earlier = (fleet.file("pool.wanted") ?? "").replace(/^wanted 1 .*$/m, "wanted 1 -");
      fleet.app.write("/srv/apps/shop/.controllers/pool.wanted", earlier);
      fleet.release("2");
      expect(fleet.run(["bring-all", "900"]).status).toBe(0);
      expect(digit(fleet, "web-8")).toBe("2");
      expect(fleet.file("pool.wanted")).toBe(earlier);
    },
    SLOW,
  );

  it(
    "keeps copies away from requests until they have the new settings, when a rotation asks for it",
    () => {
      const fleet = running();
      fleet.release("1", "KEY=new");
      fleet.server("web-9").is("broken");
      const calls = fleet.calls(() => fleet.run(["bring-all", "900", "out-first"]));
      expect(calls.filter((c) => !c.endsWith("about"))).toEqual([
        "front:",
        ...["web-8 put", "web-8 use keep", "web-9 put", "web-9 use keep"],
        "front: web-8",
      ]);
    },
    SLOW,
  );

  it(
    "goes on while a rotation holds the app only for the rotation itself",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.release("2");
      fleet.app.write("/srv/apps/shop/.snapshots/.held", "rotation 1\n");
      expect(fleet.calls(() => fleet.run(["bring-all"]))).toEqual([]);
      expect(fleet.calls(() => fleet.run(["round"]))).toEqual([]);
      fleet.run(["bring-all"], { OPSCREW_CREATED_HELD: "1" });
      expect(digit(fleet, "web-8")).toBe("2");
    },
    SLOW,
  );

  it(
    "goes on for a promotion, whose hold has the stopped marker while the app runs",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.release("2");
      fleet.app.write("/srv/apps/shop/.snapshots/.held", "promotion 1\n");
      fleet.app.write("/srv/apps/shop/.stopped", "{}\n");
      const held = (by: string) =>
        fleet.calls(() => fleet.run(["bring-all"], { OPSCREW_CREATED_HELD: by }));
      expect(held("1")).toEqual([]);
      expect(held("runs")).toContain("web-8 use keep");
      expect(digit(fleet, "web-8")).toBe("2");
    },
    SLOW,
  );

  it(
    "starts no copy of a closed app, also not for a rotation, a promotion or a deploy",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.release("2");
      fleet.app.write("/srv/apps/shop/.maintenance", "{}\n");
      for (const by of ["", "1", "runs"]) {
        const calls = fleet.calls(() => fleet.run(["bring-all"], { OPSCREW_CREATED_HELD: by }));
        expect(calls.filter((c) => c.includes("use"))).toEqual([]);
      }
      expect(digit(fleet, "web-8")).toBe("1");
    },
    SLOW,
  );

  it(
    "leaves every copy, its requests and its server alone in the controller's runs during a promotion",
    () => {
      const fleet = running({ "web-8": "app", "web-9": "app", "job-8": "mailer" });
      const files = () => [fleet.file("active-copies"), fleet.file("pool.wanted")];
      const [before, up] = [files(), fleet.server("web-8").runs];
      // The app runs on, and counts as stopped for the controllers.
      fleet.release("2");
      fleet.app.write("/srv/apps/shop/.snapshots/.held", "promotion db:2026-12-24T05:00:00.000Z\n");
      fleet.app.write("/srv/apps/shop/.stopped", "{}\n");
      expect(fleet.calls(() => expect(fleet.run(["round"]).status).toBe(0))).toEqual([]);
      expect(files()).toEqual(before);
      expect(fleet.server("web-8").runs).toEqual(up);
      expect(digit(fleet, "job-8")).toBe("1");
      // Its end takes the marker away before the hold.
      rmSync(fleet.app.native("/srv/apps/shop/.stopped"));
      expect(fleet.calls(() => fleet.run(["round"]))).toEqual([]);
      rmSync(fleet.app.native("/srv/apps/shop/.snapshots/.held"));
      fleet.run(["round"]);
      expect(fleet.round).toEqual({ "web-8": "current", "web-9": "current", "job-8": "current" });
    },
    SLOW,
  );

  it(
    "says when the front proxy can't be told, and tries that again after five minutes",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.release("2");
      fleet.front(false);
      fleet.server("web-8").is("broken");
      expect(fleet.run(["bring-all"]).said.join("\n")).toContain("may still send requests");
      expect(fleet.file("active-copies")).toBe("web-8\n");
      // Each try may ask for a certificate.
      fleet.front(true);
      const fronts = () =>
        fleet.calls(() => fleet.run(["round"])).filter((c) => c.startsWith("front"));
      expect(fronts()).toEqual([]);
      fleet.pass(301);
      expect(fronts()).toEqual(["front:"]);
    },
    SLOW,
  );

  it(
    "tells the front proxy its list again when the run that wrote it was cut off before it did",
    () => {
      const cut = () => {
        const fleet = running();
        fleet.release("1", "KEY=new");
        fleet.cutBeforeFront();
        const rotation = () => fleet.run(["bring-all", "900", "out-first"]);
        expect(fleet.fronts(() => expect(rotation().status).not.toBe(0))).toEqual(["front:"]);
        expect(fleet.file("active-copies")).toBe("web-8\nweb-9\n");
        return { fleet, rotation };
      };
      const { fleet } = cut();
      expect(fleet.fronts()).toEqual(["front: web-8 web-9"]);
      expect(fleet.fronts()).toEqual([]);

      // The rotation that goes on finds every copy as it should be, and tells it too.
      const again = cut();
      expect(again.fleet.fronts(() => expect(again.rotation().status).toBe(0))).toEqual([
        "front: web-8 web-9",
      ]);
      expect(again.fleet.fronts()).toEqual([]);

      // One that can't be told is tried again after five minutes, not in every run.
      const down = cut().fleet;
      down.front(false);
      down.run(["round"]);
      down.front(true);
      expect(down.fronts()).toEqual([]);
      down.pass(301);
      expect(down.fronts()).toEqual(["front: web-8 web-9"]);
    },
    SLOW,
  );

  it(
    "writes what it knows of a server in a file of its own, which no other run's is",
    () => {
      const fleet = running({ "web-8": "app" });
      const seen = "/srv/apps/shop/.controllers/created.seen";
      fleet.app.write(`${seen}/.web-8.new/another-run`, "");
      fleet.release("2");
      expect(fleet.run(["bring-all"]).status).toBe(0);
      expect(fleet.app.read(`${seen}/web-8`)).toMatch(/^12 b{64} [0-9a-f]{64} -\n$/);
    },
    SLOW,
  );

  it(
    "gives no traffic to a copy while app has no release for it",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.noRelease();
      expect(fleet.run(["bring-all"]).said.join("\n")).toContain("no release for it");
      expect(fleet.file("active-copies")).toBe("");
      expect(fleet.run(["start", "web-8"])).toEqual({
        status: CREATED_COPY_FAILED_EXIT,
        said: ["this server has no release for it."],
      });
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("a server that doesn't answer", () => {
  it(
    "keeps its traffic when it was on the release, and is never given up",
    () => {
      const fleet = running();
      fleet.silent("web-8");
      for (const _ of [1, 2]) {
        fleet.run(["round"]);
        expect(fleet.round).toEqual({ "web-8": "silent", "web-9": "current" });
        fleet.pass(600);
        fleet.tunnel({ [WEB_8]: 700, [WEB_9]: 20 });
      }
      expect(fleet.file("active-copies")).toBe("web-8\nweb-9\n");
      expect(fleet.run(["bring-all"]).said).toEqual([
        "warning: The server web-8 doesn't answer. It was on this release when it last did.",
      ]);
    },
    SLOW,
  );

  it(
    "gets no traffic after a deploy it missed, and is given up after three minutes",
    () => {
      const fleet = running();
      fleet.release("2");
      fleet.silent("web-8");
      expect(fleet.run(["bring-all"]).said.join("\n")).toContain(
        "warning: The server web-8 doesn't answer, and it isn't on this release.",
      );
      expect(fleet.file("active-copies")).toBe("web-9\n");
      fleet.pass(170);
      fleet.tunnel({ [WEB_8]: 300, [WEB_9]: 20 });
      fleet.run(["round"]);
      expect(fleet.round["web-8"]).toBe("silent");
      fleet.pass(20);
      fleet.tunnel({ [WEB_8]: 320, [WEB_9]: 20 });
      fleet.run(["round"]);
      expect(fleet.round["web-8"]).toBe("gone");
      // Another server under this name counts from its own first look.
      fleet.slots({ "web-8": "ready 99", "web-9": "ready 13" });
      fleet.run(["round"]);
      expect(fleet.round["web-8"]).toBe("silent");
      // One that answers again is simply brought.
      fleet.silent("web-8", false);
      fleet.run(["round"]);
      expect([fleet.round["web-8"], digit(fleet, "web-8")]).toEqual(["current", "2"]);
    },
    SLOW,
  );

  it(
    "doesn't count while the private network of app itself doesn't work",
    () => {
      const fleet = running();
      fleet.release("2");
      for (const name of ["web-8", "web-9"]) fleet.silent(name);
      const looks: [string, () => void][] = [
        ["its interface is down", () => fleet.tunnel({}, false)],
        [
          "no other server made a handshake lately",
          () => fleet.tunnel({ [KEPT]: 190, [WEB_8]: 9, [WEB_9]: 180 }),
        ],
        ["the other one has no peer", () => fleet.tunnel({ [WEB_8]: 9 })],
        ["nothing says so", () => fleet.app.write(`${TUNNEL_DIR}/shop`, "tunnel 1")],
        ["what says so is old", () => fleet.pass(181)],
      ];
      for (const [why, set] of looks) {
        set();
        fleet.run(["round"]);
        expect([why, fleet.round["web-8"]]).toEqual([why, "silent"]);
        fleet.pass(181);
      }
      // A kept server's handshake shows that it works.
      fleet.tunnel({ [KEPT]: 100 });
      fleet.run(["round"]);
      expect(fleet.round).toEqual({ "web-8": "gone", "web-9": "gone" });
    },
    SLOW,
  );

  it(
    "gives up two that both died with nobody else to tell, after half an hour",
    () => {
      const fleet = running();
      fleet.release("2");
      for (const name of ["web-8", "web-9"]) fleet.silent(name);
      // The laptop is off, which says nothing about app's own network.
      const alone = () =>
        fleet.tunnel({ [WEB_8]: 9000, [WEB_9]: 9000, [LAPTOP]: 9000 }, true, [LAPTOP]);
      const look = (seconds: number, network = alone) => {
        fleet.pass(seconds);
        network();
        fleet.run(["round"]);
        return [fleet.round["web-8"], fleet.round["web-9"]];
      };
      const silent = ["silent", "silent"];
      expect(look(0)).toEqual(silent);
      expect(look(1700)).toEqual(silent);
      // Its interface was down for a moment, so what they didn't answer until then doesn't count.
      expect(look(60, () => fleet.tunnel({}, false))).toEqual(silent);
      expect(look(1700)).toEqual(silent);
      expect(look(200)).toEqual(["gone", "gone"]);
    },
    SLOW,
  );

  it(
    "waits its three minutes from the moment somebody tells that app's own network works",
    () => {
      const fleet = running();
      fleet.release("2");
      for (const name of ["web-8", "web-9"]) fleet.silent(name);
      const look = (seconds: number, peers: Record<string, number>) => {
        fleet.pass(seconds);
        fleet.tunnel(peers, true, [LAPTOP]);
        fleet.run(["round"]);
        return fleet.round["web-8"];
      };
      expect(look(0, { [WEB_8]: 9000 })).toBe("silent");
      expect(look(1000, { [WEB_8]: 9000 })).toBe("silent");
      // Until the last look it may have been app's network that didn't work.
      expect(look(60, { [LAPTOP]: 20 })).toBe("silent");
      expect(look(100, { [LAPTOP]: 20 })).toBe("silent");
      expect(look(30, { [LAPTOP]: 20 })).toBe("gone");
    },
    SLOW,
  );

  it(
    "counts by the interface alone when the pool has no other server and no other peer",
    () => {
      const fleet = running();
      // web-9 was deleted: its peer is still there, with its last handshake.
      fleet.slots({ "web-8": "ready 12", "web-9": "none -" });
      fleet.release("2");
      fleet.silent("web-8");
      fleet.run(["round"]);
      fleet.pass(181);
      fleet.tunnel({ [WEB_8]: 400, [WEB_9]: 9000 });
      fleet.run(["round"]);
      expect(fleet.round).toEqual({ "web-8": "gone" });
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("for the scaling controller", () => {
  it(
    "says that a copy doesn't run after its server restarted, and brings it before it starts",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.server("web-8").restart();
      fleet.wanted();
      fleet.run(["round"]);
      expect(fleet.round).toEqual({ "web-8": "stopped" });
      fleet.release("2");
      expect(fleet.run(["start", "web-8"])).toEqual({
        status: CREATED_NOT_PREPARED_EXIT,
        said: [],
      });
      expect(fleet.server("web-8").runs).toEqual([]);
      // Asked for: this run sends it what it needs, and only the start itself is left.
      fleet.wanted("web-8 used");
      expect(fleet.calls(() => fleet.run(["round"])).slice(-2)).toEqual([
        "web-8 load",
        "web-8 put",
      ]);
      expect(fleet.server("web-8").runs).toEqual([]);
      const calls = fleet.calls(() => expect(fleet.run(["start", "web-8"]).status).toBe(0));
      expect(calls).toEqual(["web-8 about", "web-8 use start"]);
      expect(digit(fleet, "web-8")).toBe("2");
    },
    SLOW,
  );

  it(
    "says why a copy didn't start, and that another run is at work there",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.server("web-8").restart();
      fleet.run(["round"]);
      fleet.server("web-8").is("broken");
      expect(fleet.run(["start", "web-8"])).toEqual({
        status: CREATED_COPY_FAILED_EXIT,
        said: ["The new version did not pass its health check on web-8."],
      });
      fleet.app.write("/state/locked", "");
      expect(fleet.run(["start", "web-8"]).status).toBe(COPY_CONTROL_BUSY_EXIT);
      expect(fleet.run(["start", "app"]).status).toBe(1);
    },
    SLOW,
  );

  it(
    "tells a server that an earlier first-boot file made: it serves on, and goes once it is stopped",
    () => {
      const fleet = running({ "web-8": "app" });
      fleet.boots("web-8", "c");
      fleet.release("2");
      fleet.run(["round"]);
      expect([fleet.round["web-8"], digit(fleet, "web-8")]).toEqual(["old", "2"]);
      expect(fleet.run(["start", "web-8"]).status).toBe(CREATED_NOT_PREPARED_EXIT);
      fleet.server("web-8").restart();
      fleet.run(["round"]);
      expect(fleet.round["web-8"]).toBe("gone");
      // One that stopped answering with it, as after a new key, isn't waited for.
      const other = running({ "web-8": "app" });
      other.boots("web-8", "c");
      other.silent("web-8");
      other.run(["round"]);
      other.pass(181);
      other.tunnel();
      other.run(["round"]);
      expect(other.round["web-8"]).toBe("gone");
    },
    SLOW,
  );

  it(
    "asks no server that nothing was started on, and none that is made or deleted",
    () => {
      const fleet = running();
      fleet.active();
      fleet.wanted("web-9 failed 13");
      expect(fleet.calls(() => fleet.run(["round"]))).toEqual([]);
      for (const state of ["asked run-1", "making 12", "leaving 12", "deleting 12", "none -"]) {
        fleet.slots({ "web-8": state });
        fleet.wanted("web-8 used");
        expect(fleet.calls(() => fleet.run(["round"]))).toEqual([]);
      }
      // Its own files are damaged: every server that is there is asked, but none is guessed.
      fleet.slots({ "web-8": "ready 12" });
      fleet.app.write("/srv/apps/shop/.controllers/pool.wanted", "half");
      expect(fleet.calls(() => fleet.run(["round"]))).toEqual(["web-8 about"]);
      fleet.app.write("/srv/apps/shop/.controllers/pool.slots", "half");
      fleet.run(["round"]);
      expect(fleet.file("created.round")).toBeUndefined();
      expect(fleet.run(["bring-all"]).said.join("\n")).toContain("pool.slots");
    },
    SLOW,
  );

  it(
    "forgets the host key of a server that is gone",
    () => {
      const fleet = running();
      expect(fleet.hostKeys()).toEqual(["12", "13"]);
      fleet.slots({ "web-8": "ready 14", "web-9": "ready 13" });
      fleet.run(["round"]);
      expect(fleet.hostKeys()).toEqual(["13", "14"]);
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("while the app is stopped", () => {
  it(
    "stops every copy, lets the free servers go, and gives a silent one up",
    () => {
      const fleet = running({ "web-8": "app", "web-9": "app", "job-8": "mailer" });
      fleet.active("web-2", "web-8", "web-9");
      fleet.silent("web-9");
      fleet.app.write("/srv/apps/shop/.stopped", "");
      const { said } = fleet.run(["stop-all"]);
      expect(said.at(-1)).toContain("The server web-9 doesn't answer");
      expect(fleet.server("web-8").runs).toEqual([]);
      expect(fleet.file("active-copies")).toBe("web-2\n");
      expect(fleet.file("pool.wanted")).toMatch(
        new RegExp(`^wanted 1 ${BOOT}\nweb-9 used\n(job-8 used\n)?end\n$`),
      );
      // Another run is at the copies: this one comes back a minute later.
      fleet.server("job-8").restart();
      const before = fleet.file("pool.wanted");
      fleet.busy(true);
      expect(fleet.calls(() => fleet.run(["round"]))).toEqual([]);
      expect(fleet.file("pool.wanted")).toBe(before);
      fleet.busy(false);
      // The worker's last job is over by now.
      fleet.pass(181);
      fleet.tunnel({ [WEB_8]: 20 });
      fleet.run(["round"]);
      expect(fleet.file("pool.wanted")).toBe(`wanted 1 ${BOOT}\nweb-9 failed 13\nend\n`);
      expect(fleet.run(["bring-all"])).toEqual({ status: 0, said: [] });
    },
    SLOW,
  );

  it(
    "tells the front proxy once the app is started again which copies are gone",
    () => {
      const fleet = running();
      fleet.active("web-2", "web-8", "web-9");
      fleet.app.write("/srv/apps/shop/.stopped", "{}\n");
      expect(fleet.fronts(() => fleet.run(["stop-all"]))).toEqual([]);
      expect(fleet.fronts()).toEqual([]);
      rmSync(fleet.app.native("/srv/apps/shop/.stopped"));
      expect(fleet.fronts()).toEqual(["front: web-2"]);
      expect(fleet.fronts()).toEqual([]);
    },
    SLOW,
  );

  it(
    "waits for what holds a stopped app, also when the hold comes while the copies stop",
    () => {
      const fleet = running();
      const held = fleet.app.posix("/srv/apps/shop/.snapshots/.held");
      const files = () => [fleet.file("active-copies"), fleet.file("pool.wanted")];
      const before = files();
      fleet.app.write("/srv/apps/shop/.stopped", "{}\n");
      fleet.app.write("/srv/apps/shop/.snapshots/.held", "restore\n");
      expect(fleet.calls(() => fleet.run(["round"]))).toEqual([]);
      rmSync(fleet.app.native("/srv/apps/shop/.snapshots/.held"));
      fleet.app.write("/state/then-stop.sh", `echo restore > '${held}'\n`);
      expect(fleet.calls(() => fleet.run(["round"]))).toContain("web-8 stop");
      expect(files()).toEqual(before);
      rmSync(fleet.app.native("/srv/apps/shop/.snapshots/.held"));
      fleet.run(["round"]);
      expect(files()).toEqual(["", `wanted 1 ${BOOT}\nend\n`]);
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("while the app goes on without them", () => {
  it(
    "stops them all once no request goes there any more, and lets their servers go",
    () => {
      const fleet = running({ "web-8": "app", "job-8": "mailer" });
      fleet.active("web-2", "web-8");
      const calls = fleet.calls(() => expect(fleet.run(["stop-all"]).status).toBe(0));
      expect(calls.indexOf("front: web-2")).toBe(0);
      expect(calls).toContain("web-8 stop");
      expect(fleet.server("web-8").runs).toEqual([]);
      expect(fleet.file("active-copies")).toBe("web-2\n");
      expect(fleet.file("pool.wanted")).not.toContain("web-8");
      expect(fleet.fronts()).toEqual([]);
      // Only one service's: the other's keep serving.
      const one = running({ "web-8": "app", "job-8": "mailer" });
      one.active("web-2", "web-8");
      const asked = one.calls(() => expect(one.run(["stop-all", "mailer"]).status).toBe(0));
      expect(asked.join()).not.toMatch(/front:|web-8/);
      expect(asked).toContain("job-8 worker-stop");
      expect(one.file("active-copies")).toBe("web-2\nweb-8\n");
      expect(one.file("pool.wanted")).toContain("web-8 used");
      // A front proxy that can't be told keeps no copy running.
      const other = running({ "web-8": "app" });
      other.active("web-8");
      other.front(false);
      expect(other.run(["stop-all"]).said[0]).toContain("The front proxy couldn't be told");
      expect(other.server("web-8").runs).toEqual([]);
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("stop-all", () => {
  it(
    "doesn't take a copy that another run is at for a stopped one",
    () => {
      const fleet = running({ "web-8": "app" });
      const wanted = fleet.file("pool.wanted");
      fleet.busy(true);
      const { said } = fleet.run(["stop-all"]);
      expect(said).toEqual([expect.stringContaining(`app on web-8 ${CREATED_ENDING_TEXT}`)]);
      expect(fleet.server("web-8").runs).not.toEqual([]);
      expect(fleet.file("pool.wanted")).toBe(wanted);
      fleet.busy(false);
      expect(fleet.run(["stop-all"])).toEqual({ status: 0, said: [] });
      expect(fleet.server("web-8").runs).toEqual([]);
    },
    SLOW,
  );

  it.each(["missing", "damaged", "from before a restart"])(
    "asks every server that may exist while the record of them is %s",
    (how) => {
      const fleet = running({ "web-8": "app", "web-9": "app", "job-9": "mailer" });
      const file = "/srv/apps/shop/.controllers/pool.slots";
      const seen = "/srv/apps/shop/.controllers/created.seen/job-9";
      const slots = fleet.file("pool.slots") ?? "";
      const before = fleet.app.read(seen);
      if (how === "missing") rmSync(fleet.app.native(file));
      else if (how === "damaged") fleet.app.write(file, slots.replace("end\n", ""));
      else fleet.app.write(file, slots.replace(BOOT, BOOT.replaceAll(/[0-9]/g, "a")));
      fleet.silent("job-9");
      const { status, said } = fleet.run(["stop-all"]);
      expect(status).toBe(0);
      expect(said).toEqual([
        expect.stringMatching(/pool\.slots\) is missing or damaged.* didn't answer: job-9\./),
      ]);
      expect([fleet.server("web-8").runs, fleet.server("web-9").runs]).toEqual([[], []]);
      expect(fleet.file("active-copies")).toBe("");
      // Nothing is concluded from it about the server that is silent.
      expect(fleet.file("pool.wanted")).toBe(`wanted 1 ${BOOT}\njob-9 used\nend\n`);
      expect(fleet.app.read(seen)).toBe(before);
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("while the pool is taken away", () => {
  const REMOVE = `remove 1 ${BOOT}\nend\n`;

  it(
    "starts nothing after a deploy when a removal stopped half way, and still stops what runs",
    () => {
      const fleet = running();
      fleet.removing();
      fleet.active("web-2");
      fleet.release("2");
      // A promotion, whose hold has the stopped marker too, gets the same answer as a deploy.
      const runs = [
        [["bring-all", "900"]],
        [["bring-all", "900", "out-first"], { OPSCREW_CREATED_HELD: "runs" }],
        [["round"]],
      ] as const;
      for (const [verb, env] of runs) {
        const result = () => fleet.run([...verb], env);
        const calls = fleet.calls(() => expect(result()).toEqual({ status: 0, said: [] }));
        expect(calls).toEqual([]);
      }
      // Never the answer of a copy that runs.
      expect(fleet.run(["start", "web-8"]).status).toBe(COPY_CONTROL_BUSY_EXIT);
      expect(digit(fleet, "web-8")).toBe("1");
      fleet.silent("web-9");
      const { said } = fleet.run(["stop-all"], { OPSCREW_POOL_GOES: "1" });
      expect(said).toEqual([
        "warning: The server web-9 doesn't answer, so it isn't known to have stopped. It is deleted all the same.",
      ]);
      expect(fleet.server("web-8").runs).toEqual([]);
      expect([fleet.file("pool.wanted"), fleet.file("active-copies")]).toEqual([REMOVE, "web-2\n"]);
    },
    SLOW,
  );

  it(
    "starts no copy again and gives it no requests when the removal comes in the middle of a rotation",
    () => {
      const wanted = "/srv/apps/shop/.controllers/pool.wanted";
      const during = (verb: "put" | "use", text: string) => {
        const fleet = running({ "web-8": "app" });
        fleet.active("web-2", "web-8");
        fleet.app.write("/srv/apps/shop/.snapshots/.held", "rotation 1\n");
        fleet.release("1", "KEY=new");
        fleet.app.write("/state/then.txt", text);
        const [from, to] = [fleet.app.posix("/state/then.txt"), fleet.app.posix(wanted)];
        fleet.app.write(`/state/then-${verb}.sh`, `cp '${from}' '${to}'\n`);
        const calls = fleet.calls(() =>
          fleet.run(["bring-all", "900", "out-first"], { OPSCREW_CREATED_HELD: "1" }),
        );
        expect(fleet.file("active-copies")).toBe("web-2\n");
        expect(fleet.file("pool.wanted")).toBe(text);
        return calls.filter((call) => !call.endsWith("about"));
      };
      expect(during("put", REMOVE)).toEqual(["front: web-2", "web-8 put"]);
      expect(during("use", REMOVE)).toEqual(["front: web-2", "web-8 put", "web-8 use keep"]);
      // The same once `stop-all` let its server go.
      expect(during("use", `wanted 1 ${BOOT}\nend\n`)).toEqual([
        ...["front: web-2", "web-8 put", "web-8 use keep"],
      ]);
    },
    SLOW,
  );
});

describe.skipIf(!SH_OK)("root's part", () => {
  const PEER = (letter: string) => `${letter.repeat(43)}=`;

  it("writes each peer's address and last handshake, whether it is a kept server, and no key", () => {
    const h = new ShellHarness();
    onTestFinished(() => h.dispose());
    h.stub(
      "wg",
      `[ "$2" = wg-shop ] || exit 1
case "$3" in
  allowed-ips) printf '%s\\t%s\\n' '${PEER("A")}' '10.200.4.1/32' '${PEER("B")}' '10.200.4.18/32' '${PEER("C")}' '(none)' ;;
  latest-handshakes) printf '%s\\t%s\\n' '${PEER("A")}' 1760000000 '${PEER("B")}' 0 ;;
  persistent-keepalive) printf '%s\\t%s\\n' '${PEER("A")}' 25 '${PEER("B")}' off '${PEER("C")}' off ;;
esac`,
    );
    h.stub("date", "echo 1760000060");
    h.write(CREATED_COPIES_SCRIPT, h.rooted(renderCreatedCopiesScript()));
    const run = (net: string) =>
      spawnSync(
        "sh",
        [
          "-c",
          'PATH="$1/bin:/usr/bin:/bin"; export PATH; exec sh "$2" shop tunnel "$3"',
          "_",
          h.root,
          h.posix(CREATED_COPIES_SCRIPT),
          net,
        ],
        { encoding: "utf8", env: { ...process.env, OPSCREW_NET_DIR: h.posix("/net") } },
      );
    expect(run("wg-shop")).toMatchObject({ status: 0, stderr: "" });
    expect(h.read(`${TUNNEL_DIR}/shop`)).toBe(
      "tunnel 1 1760000060 up\n10.200.4.1 1760000000 kept\n10.200.4.18 0 -\nend\n",
    );
    h.write("/net/wg-shop/operstate", "down\n");
    run("wg-shop");
    expect(h.read(`${TUNNEL_DIR}/shop`)).toBe("tunnel 1 1760000060 down\nend\n");
    run("wg-gone");
    expect(h.read(`${TUNNEL_DIR}/shop`)).toBe("tunnel 1 1760000060 down\nend\n");
    expect(run("x; id").status).toBe(2);
  });
});
