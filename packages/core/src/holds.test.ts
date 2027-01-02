import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APP_MARKERS,
  APP_WAITS_FNS,
  type AppMarker,
  CLOSED_FILE,
  closedTest,
  describeHold,
  HOLD_FILE,
  HOLD_STOPS,
  holdLine,
  holdReasonCase,
  holdTest,
  moveWaitingTest,
  NAMED_ROTATIONS,
  NOT_DEPLOYED_REASONS,
  namedHoldId,
  namedHoldOf,
  otherHoldTest,
  parseHold,
  restoreHoldText,
  type UnfinishedService,
} from "./holds";

const posix = (path: string) => path.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1");
const HASH = "ab".repeat(32);

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "opscrew-holds-"));
  mkdirSync(join(root, "app"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(file: string, text = ""): void {
  const path = join(root, "app", file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Runs `test` in the app's folder with the functions and `docker` answering `docker`. */
function sh(test: string, docker = ":"): boolean {
  const script = `set -eu\ndocker() { ${docker}; }\n${APP_WAITS_FNS}\ncd "$APP"\nif ${test}; then exit 0; fi\nexit 9`;
  const run = spawnSync("sh", ["-c", script], {
    env: {
      ...process.env,
      APP: posix(join(root, "app")),
      OPSCREW_UNLOCKED_DIR: posix(join(root, "unlocked")),
    },
    encoding: "utf8",
  });
  expect(run.stderr).toBe("");
  expect([0, 9]).toContain(run.status);
  return run.status === 0;
}
const WAITS = 'app_waits "$APP" shop';

describe("the markers' table", () => {
  it("has a test in the controllers' check for each marker that stops them", () => {
    for (const marker of Object.values<AppMarker>(APP_MARKERS)) {
      expect(marker.stops).toContain("controllers");
      if (marker.file !== undefined) expect(APP_WAITS_FNS).toContain(`"$1/${marker.file}"`);
    }
    expect(APP_WAITS_FNS).toContain("com.docker.compose.service=canary");
  });

  it("stops everything on a hold", () => {
    expect(APP_MARKERS.hold.stops).toEqual([
      "controllers",
      "copy-command",
      "deploys",
      "app-control",
    ]);
  });

  it("lets a deploy go on while the app is closed, and nothing else", () => {
    expect(APP_MARKERS.closed.stops).toEqual(["controllers", "copy-command", "app-control"]);
  });

  it("lets the app start and stop while only its encryption waits for its deploy", () => {
    const { encryption, ...others } = HOLD_STOPS;
    expect(encryption).toEqual(["controllers", "copy-command", "deploys"]);
    for (const stops of Object.values(others)) expect(stops).toEqual(APP_MARKERS.hold.stops);
  });
});

describe("the rendered checks", () => {
  it("write the hold's test the same way, relative or below a folder", () => {
    expect(holdTest()).toBe("[ -f .snapshots/.held ]");
    expect(holdTest("$APP_DIR")).toBe('[ -f "$APP_DIR/.snapshots/.held" ]');
    expect(APP_WAITS_FNS).toContain(holdTest("$1"));
  });

  it("lets a controller go on when nothing is there", () => {
    expect(sh(WAITS)).toBe(false);
  });

  it.each([
    ["a restore", HOLD_FILE, ""],
    ["a promotion", HOLD_FILE, "promotion 1\n"],
    ["a hold it does not know", HOLD_FILE, "somebody else\n"],
    ["a move whose data is not here yet", ".move.waiting", ""],
    ["a move whose workers wait for the switch", ".move.beside", ""],
    ["opscrew stop", ".stopped", "{}"],
    ["opscrew maintenance on", CLOSED_FILE, "{}"],
    ["paused deploys", ".controllers/paused", "{}"],
  ])("makes a controller wait for %s", (_what, file, text) => {
    put(file, text);
    expect(sh(WAITS)).toBe(true);
  });

  it("tells the encryption's hold from every other", () => {
    expect(sh(otherHoldTest())).toBe(false);
    for (const [text, other] of [
      ["", true],
      ["promotion 1\n", true],
      ["encryption", true],
      ["encryption 2026-12-24T10:00:00Z\n", false],
      ["encryption locked\n", false],
    ] as const) {
      put(HOLD_FILE, text);
      expect(sh(otherHoldTest()), text).toBe(other);
      expect(sh(otherHoldTest("$APP")), text).toBe(other);
      // The controllers wait for that one too.
      expect(sh(WAITS)).toBe(true);
    }
  });

  it("counts a closed app as stopped, and tells it from one that opscrew stop stopped", () => {
    put(".stopped", "{}");
    expect(sh('app_stopped "$APP"')).toBe(true);
    expect(sh('app_closed "$APP"')).toBe(false);
    rmSync(join(root, "app", ".stopped"));
    put(CLOSED_FILE, "{}");
    expect(sh('app_stopped "$APP"')).toBe(true);
    expect(sh('app_closed "$APP"')).toBe(true);
    // The hold is another thing: a restore takes its own beside it.
    expect(sh('app_held "$APP"')).toBe(false);
    expect(sh(closedTest())).toBe(true);
    expect(sh(closedTest("$APP"))).toBe(true);
  });

  it("goes on once a move copied the data", () => {
    put(".move.waiting", "copied\n");
    expect(sh(WAITS)).toBe(false);
    expect(sh(moveWaitingTest())).toBe(false);
  });

  it("waits while the encrypted data is not open", () => {
    mkdirSync(join(root, "app", ".crypt"));
    expect(sh(WAITS)).toBe(true);
    mkdirSync(join(root, "unlocked"));
    writeFileSync(join(root, "unlocked", "shop"), "");
    expect(sh(WAITS)).toBe(false);
  });

  it("reads a canary from its container, and from kamal-proxy once the container is gone", () => {
    expect(sh(WAITS, 'case "$*" in *service=canary*) echo c1 ;; esac')).toBe(true);
    // Docker lists a container between two restarts as restarting, not as running (finding 15).
    expect(sh(WAITS, 'case "$*" in *service=canary*status=restarting*) echo c1 ;; esac')).toBe(
      true,
    );
    const proxy = (list: string) =>
      `case "$*" in *service=app-proxy*) echo p1 ;; exec*) echo '${list}' ;; esac`;
    expect(sh(WAITS, proxy('{"shop": {"rollout": {"enabled": true, "targets": []}}}'))).toBe(true);
    expect(sh(WAITS, proxy('{"shop": {"rollout": {"targets": ["canary:80"]}}}'))).toBe(true);
    expect(sh(WAITS, proxy('{"shop": {"rollout": {"enabled": false, "targets": []}}}'))).toBe(
      false,
    );
    expect(sh(WAITS, proxy('{"shop": {}}'))).toBe(false);
  });

  it("reads only the app's own service where its proxy serves others too (126, finding 41)", () => {
    const service = (target: string, rollout: object = { enabled: false, targets: [] }) => ({
      hosts: [],
      targets: [target],
      state: "running",
      rollout: { percentage: 0, allowlist: [], read_targets: [], ...rollout },
    });
    const proxy = (list: object) =>
      `case "$*" in *service=app-proxy*) echo p1 ;; exec*) echo '${JSON.stringify(list, null, 2)}' ;; esac`;
    // Sorted before and after the app's, as kamal-proxy lists them.
    const others = {
      "opscrew-balancer-check": service("127.0.0.1:8081"),
      "shop-admin-stats": service("stats:3000"),
    };
    const among = (shop: object) => {
      const { "shop-admin-stats": after, ...before } = others;
      return proxy({ ...before, shop, "shop-admin-stats": after });
    };
    expect(sh(WAITS, among(service("app-1:3000")))).toBe(false);
    expect(sh(WAITS, proxy(others))).toBe(false);
    expect(sh(WAITS, among(service("app-1:3000", { enabled: true, targets: [] })))).toBe(true);
    expect(
      sh(WAITS, among(service("app-1:3000", { enabled: false, targets: ["canary-1:3000"] }))),
    ).toBe(true);
    // An app may have the name of a service's own rollout (finding 49).
    const rollout = (on: boolean) =>
      proxy({ ...others, rollout: service("app-1:3000", { enabled: on, targets: [] }) });
    expect(sh('app_waits "$APP" rollout', rollout(true))).toBe(true);
    expect(sh('app_waits "$APP" rollout', rollout(false))).toBe(false);
  });

  it("waits when Docker can't say whether a canary runs (#611, finding 1)", () => {
    expect(sh(WAITS, "return 1")).toBe(true);
    // The canary's containers were listed, the proxy's not.
    expect(sh(WAITS, 'case "$*" in *service=app-proxy*) return 1 ;; esac')).toBe(true);
    // A proxy that doesn't answer: only an app with a canary's container, in any state, waits.
    const silent = (exited: string) =>
      `case "$*" in *"ps -a"*service=canary*) ${exited} ;; *service=app-proxy*) echo p1 ;; exec*) return 1 ;; esac`;
    expect(sh(WAITS, silent("echo c1"))).toBe(true);
    expect(sh(WAITS, silent("return 1"))).toBe(true);
    expect(sh(WAITS, silent(":"))).toBe(false);
  });
});

describe("who holds the app", () => {
  it.each([
    ["", { by: "restore" }],
    ["\n", { by: "restore" }],
    ["restore\n", { by: "restore" }],
    [
      "restore\ngame\ndata:db=20261107T120000Z\napp:my_files@20261107T115959Z\napp:cache+20261108T000000Z\n",
      {
        by: "restore",
        game: true,
        unfinished: [
          { server: "data", service: "db", mark: "copy", at: "20261107T120000Z" },
          { server: "app", service: "my_files", mark: "began", at: "20261107T115959Z" },
          { server: "app", service: "cache", mark: "found", at: "20261108T000000Z" },
        ],
      },
    ],
    // As a script prints it on one line, cut short.
    [
      "restore data:db=20261107T120000Z app:cac",
      {
        by: "restore",
        unfinished: [{ server: "data", service: "db", mark: "copy", at: "20261107T120000Z" }],
      },
    ],
    [`rotation ${HASH}\n`, { by: "rotation", id: HASH }],
    ["move m1", { by: "move", id: "m1" }],
    ["promotion 2026-12-23T10:00:00.000Z\n", { by: "promotion", id: "2026-12-23T10:00:00.000Z" }],
    ["encryption 2026-12-24T10:00:00Z\n", { by: "encryption", id: "2026-12-24T10:00:00Z" }],
    ["promotion", { by: "unknown" }],
    ["promotion a b", { by: "unknown" }],
    ["promotion $(id)", { by: "unknown" }],
  ])("reads %j", (text, hold) => {
    expect(parseHold(text)).toEqual(hold);
  });

  it("writes a line it reads back, and no other", () => {
    expect(parseHold(holdLine("promotion", "p-1"))).toEqual({ by: "promotion", id: "p-1" });
    expect(() => holdLine("promotion", "a b")).toThrow();
  });

  it("writes what a restore left unfinished, reads it back, and says how it goes back", () => {
    const unfinished: UnfinishedService[] = [
      { server: "data", service: "db", mark: "copy", at: "20261107T120000Z" },
      { server: "data", service: "stats", mark: "copy", at: "20261107T120000Z" },
      { server: "app", service: "cache", mark: "found", at: "20261108T093000Z" },
    ];
    const text = restoreHoldText(unfinished, { game: true });
    expect(text.split("\n")[0]).toBe("restore");
    expect(parseHold(text)).toEqual({ by: "restore", game: true, unfinished });
    const { end } = describeHold(parseHold(text), " --env staging");
    expect(end).toContain(
      "on server data, `opscrew restore 20261107T120000Z --env staging --allow-other-version` (db, stats)",
    );
    expect(end).toContain(
      "on the app's server, a snapshot of cache from before 2026-11-08 09:30 UTC",
    );
    expect(end).toContain("`sh snapshot.sh resume`");
    expect(() =>
      restoreHoldText([{ server: "data", service: "a b", mark: "copy", at: "1" }]),
    ).toThrow();
  });

  it("names what a native game's copies need, its start, and an older copy", () => {
    const hold = parseHold("restore\ngame\ndata:db=20261107T120000Z\n");
    const { end } = describeHold(hold, "", { unit: "opscrew-gamesrv-shop.service" });
    expect(end).toContain("`opscrew restore 20261107T120000Z --allow-other-version` (db)");
    expect(end).toContain("a snapshot of the same service from before that one works too");
    expect(end).toContain("start the game with `systemctl restart opscrew-gamesrv-shop.service`");
    expect(describeHold(hold).end).toContain("--allow-other-version` (db)");
    expect(describeHold({ by: "restore" }, "", { unit: "x" }).end).toContain(
      "`opscrew restore <id> --allow-other-version`",
    );
    expect(describeHold({ by: "restore" }).end).not.toContain("--allow-other-version");
  });

  it("says how each hold ends", () => {
    for (const text of [
      "",
      `rotation ${HASH}`,
      "move m1",
      "promotion p1",
      "encryption 1",
      "encryption locked",
    ]) {
      const said = describeHold(parseHold(text), " --env staging");
      expect(said.who).not.toBe("");
      expect(said.end).toMatch(/`opscrew [a-z ]+.* --env staging`/);
    }
    expect(describeHold(parseHold("encryption 1")).end).toMatch(/^Merge the pull request/);
    expect(describeHold(parseHold("encryption locked")).end).toContain("opscrew unlock");
    for (const name of NAMED_ROTATIONS) {
      // With the run that took it, or without one, it goes forward only: no `--undo`.
      for (const run of [undefined, "0123456789abcdef"]) {
        const id = namedHoldId(name, run);
        expect(describeHold(parseHold(holdLine("rotation", id)), " --env staging")).toEqual({
          who: "A credential rotation",
          end: `Finish it${name === "edge-origin-token" ? " on the computer that began it" : ""} with \`opscrew rotate ${name} --env staging\`. Then try again.`,
        });
        expect(namedHoldOf(id)).toEqual(run === undefined ? { name } : { name, run });
      }
    }
    expect(namedHoldOf(HASH)).toBeUndefined();
    // No command of this version shows it, so none is named.
    expect(describeHold(parseHold("x")).end).toBe(
      "Update OpsCrew, then try again: a newer version says what holds the app and how to end it.",
    );
  });
});

describe("why a deploy put nothing live (#509)", () => {
  it("has a word, or none on purpose, for each marker that stops a deploy", () => {
    const stopping = Object.entries<AppMarker>(APP_MARKERS)
      .filter(([, marker]) => marker.stops.includes("deploys"))
      .map(([name]) => name);
    expect(Object.keys(NOT_DEPLOYED_REASONS).sort()).toEqual(stopping.sort());
  });

  it.each([
    "",
    `rotation ${HASH}`,
    "move m1",
    "promotion p1",
    "encryption 1",
    "somebody else",
    "move",
  ])("says the holder's word in a script as the table does (%j)", (text) => {
    put(HOLD_FILE, text);
    const script = `held="held $(cat ${HOLD_FILE})"; ${holdReasonCase("held", (word) => `echo ${word}`)}`;
    const run = spawnSync("sh", ["-c", script], { cwd: join(root, "app"), encoding: "utf8" });
    expect(run.stdout.trim()).toBe(NOT_DEPLOYED_REASONS.hold[parseHold(text).by]);
  });
});
