// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderSwarmStack } from "./index";
import { STAGE_QUIET_LOOKS } from "./stage-state";

/*
 * The stamp's loop for a stack that Portainer deploys in stages, in a real shell. `curl` answers as
 * Docker's API does through swarm-status: compact JSON, with the services' passwords in it.
 */

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const SECRET = sha256Hex("owner's password").slice(0, 32);
const RUN = "51896955498-1";
const DB = `postgres:17@sha256:${"d".repeat(64)}`;

const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" }, releaseCommand: "x" });
const plan = DeployPlanSchema.parse({
  ...base,
  target: { ...base.target, swarm: true },
  deploy: { ...base.deploy, snapshots: false },
  services: base.services.map((service) =>
    service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
  ),
});
const { stack, configs } = renderSwarmStack(plan, testContext(), {
  configs: "external",
  dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
});
const { services } = parse(stack.content) as {
  services: Record<string, { entrypoint: string[] }>;
};
const loop = (services.stamp?.entrypoint[2] ?? "").replaceAll("$$", "$");

const time = (n: number) => `2026-12-26T07:00:${String(n).padStart(2, "0")}.335971686Z`;
const id = (name: string) => name.replaceAll(/[^a-z0-9]/g, "").padEnd(25, "0");

/** A service of the stack as Docker answers it, updated at the second `at`. */
function service(
  name: string,
  o: { env?: string[]; image?: string; at?: number; update?: string; before?: string[] } = {},
): string {
  const spec = (env: string[]) => ({
    Name: `opscrew-shop_${name}`,
    TaskTemplate: {
      ContainerSpec: { Image: o.image ?? DB, Env: [`PASSWORD=${SECRET}`, ...env] },
    },
  });
  return JSON.stringify({
    ID: id(name),
    Version: { Index: 5 },
    CreatedAt: time(0),
    UpdatedAt: time(o.at ?? 1),
    Spec: spec(o.env ?? []),
    ...(o.before === undefined ? {} : { PreviousSpec: spec(o.before) }),
    ...(o.update === undefined
      ? {}
      : { UpdateStatus: { State: o.update, StartedAt: time(1), Message: "update" } }),
  });
}

/** One task as Docker answers it; its network follows, as an object with an ID of its own. */
const task = (
  state: string,
  o: { env?: string[]; image?: string; exit?: number; desired?: string } = {},
) => ({
  ID: id(state),
  Version: { Index: 7 },
  CreatedAt: time(1),
  UpdatedAt: time(2),
  Spec: { ContainerSpec: { Image: o.image ?? DB, Env: [`PASSWORD=${SECRET}`, ...(o.env ?? [])] } },
  Status: {
    Timestamp: time(2),
    State: state,
    Message: "x",
    ...(o.exit === undefined
      ? {}
      : { ContainerStatus: { ContainerID: "c", PID: 0, ExitCode: o.exit } }),
  },
  DesiredState: o.desired ?? "running",
  NetworksAttachments: [{ Network: { ID: id("net"), Version: { Index: 1 } } }],
});

/** What each service and its tasks answer at one look; a service that is missing answers 404. */
type Look = Record<string, { service: string; tasks: ReturnType<typeof task>[] }>;

const idle = [`OPSCREW_RELEASE=skip`, `OPSCREW_RUN=${RUN}`];
const live = [`OPSCREW_RELEASE=run`, `OPSCREW_RUN=${RUN}`];
const setup = [`OPSCREW_RUN=${RUN}`];
/** The first stage, done. */
const done: Look = {
  release: {
    service: service("release", { env: idle }),
    tasks: [task("complete", { env: idle, exit: 0, desired: "shutdown" })],
  },
  "db-init": {
    service: service("db-init", { env: setup }),
    tasks: [task("complete", { env: setup, exit: 0, desired: "shutdown" })],
  },
  db: { service: service("db", { update: "completed" }), tasks: [task("running", { exit: 0 })] },
};

const FAKES = [
  "look=0",
  "curl() {",
  "  for url; do :; done",
  '  case "$url" in',
  '    */services/*) name="${url##*_}"; kind=service ;;',
  '    */tasks\\?*) name="${url#*opscrew-shop_}"; name="${name%%%*}"; kind=tasks ;;',
  "  esac",
  '  answer="$WORK/look-$look/$name.$kind"',
  '  [ -f "$answer" ] || { echo "curl: (22) The requested URL returned error: 404" >&2; return 22; }',
  '  cat "$answer"',
  "}",
  "sleep() {",
  '  tail -n 1 "$WORK/version/version" >> "$WORK/lines" 2> /dev/null || echo - >> "$WORK/lines"',
  '  head -n 1 "$WORK/version/version" >> "$WORK/versions" 2> /dev/null',
  "  look=$((look + 1))",
  '  [ -d "$WORK/look-$look" ] || exit 0',
  "}",
].join("\n");

let work = "";
afterEach(() => {
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

function stamp(looks: Look[], before?: string) {
  work = mkdtempSync(join(tmpdir(), "opscrew-stage-state-"));
  mkdirSync(join(work, "version"));
  if (before !== undefined) writeFileSync(join(work, "version", "version"), before);
  looks.forEach((look, n) => {
    const dir = join(work, `look-${n}`);
    mkdirSync(dir);
    for (const [name, { service: spec, tasks }] of Object.entries(look)) {
      writeFileSync(join(dir, `${name}.service`), spec);
      writeFileSync(join(dir, `${name}.tasks`), `${JSON.stringify(tasks)}\n`);
    }
  });
  const root = work.replaceAll("\\", "/");
  const script = `${FAKES}\n${loop.replaceAll("/version/", `${root}/version/`)}`;
  const result = spawnSync("sh", ["-c", script], {
    env: {
      ...process.env,
      WORK: root,
      OPSCREW_APP_IMAGE: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
      OPSCREW_APP_VERSION: "aaaaaaaaaaaa",
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = `${result.stdout}${result.stderr}`;
  expect(result.status, output).toBe(0);
  const read = (name: string) => readFileSync(join(work, name), "utf8").trimEnd().split("\n");
  // Nothing Docker said of a service's settings leaves the shell: not in its output, nor on disk.
  const kept = readdirSync(join(work, "version")).map((name) => read(join("version", name)));
  expect(`${output}${JSON.stringify(kept)}${read("lines").join("\n")}`).not.toContain(SECRET);
  return { lines: read("lines"), versions: read("versions") };
}

const times = (n: number, look: Look) => Array.from({ length: n }, () => look);

describe.skipIf(!SH_OK)("the state of a deploy in stages (sh, fake curl)", () => {
  it("is ready once the setups are done and the data services stay as they are", () => {
    const { lines, versions } = stamp(times(STAGE_QUIET_LOOKS + 1, done), "bbbbbbbbbbbb\n");
    expect(lines).toEqual([
      ...Array.from({ length: STAGE_QUIET_LOOKS - 1 }, () => `${RUN} waiting`),
      `${RUN} ready`,
      `${RUN} ready`,
    ]);
    // The first line stays the version that runs.
    expect(new Set(versions)).toEqual(new Set(["bbbbbbbbbbbb"]));
  });

  it("counts again when a service is updated meanwhile, as one may not have had its turn", () => {
    const later = (at: number): Look => ({
      ...done,
      db: { service: service("db", { at }), tasks: [task("running")] },
    });
    const { lines } = stamp([
      ...times(STAGE_QUIET_LOOKS - 1, later(1)),
      ...times(STAGE_QUIET_LOOKS, later(9)),
    ]);
    expect(lines.filter((line) => line === `${RUN} ready`)).toHaveLength(1);
  });

  it("waits for a service that isn't there, isn't healthy or still runs its old image", () => {
    const { db: _db, ...missing } = done;
    const other = `postgres:17@sha256:${"e".repeat(64)}`;
    const looks: [string, Look][] = [
      ["db", missing],
      ["db", { ...done, db: { service: service("db"), tasks: [task("starting")] } }],
      ["db", { ...done, db: { service: service("db"), tasks: [] } }],
      [
        "db",
        { ...done, db: { service: service("db"), tasks: [task("running", { image: other })] } },
      ],
      [
        "db",
        {
          ...done,
          db: { service: service("db", { update: "updating" }), tasks: [task("running")] },
        },
      ],
      // The setup of an earlier deploy.
      [
        "db-init",
        {
          ...done,
          "db-init": {
            service: service("db-init", { env: ["OPSCREW_RUN=1-1"], before: setup }),
            tasks: done["db-init"]?.tasks ?? [],
          },
        },
      ],
      [
        "db-init",
        { ...done, "db-init": { service: service("db-init", { env: setup }), tasks: [] } },
      ],
    ];
    for (const [name, look] of looks) {
      const { lines } = stamp(times(STAGE_QUIET_LOOKS + 1, look));
      expect(new Set(lines), JSON.stringify(look)).toEqual(new Set([`${RUN} waiting ${name}`]));
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("names a setup that failed at once, and a database Swarm couldn't update", () => {
    const setupFailed = stamp([
      {
        ...done,
        "db-init": {
          service: service("db-init", { env: setup }),
          tasks: [
            task("failed", { env: setup, exit: 3, desired: "shutdown" }),
            // An earlier deploy's.
            task("complete", { env: ["OPSCREW_RUN=1-1"], exit: 0, desired: "shutdown" }),
          ],
        },
      },
    ]);
    expect(setupFailed.lines).toEqual([`${RUN} failed db-init 3`]);
    rmSync(work, { recursive: true, force: true });
    const paused = {
      ...done,
      db: { service: service("db", { update: "paused" }), tasks: [task("running")] },
    };
    expect(stamp(times(STAGE_QUIET_LOOKS, paused)).lines.at(-1)).toBe(`${RUN} failed db paused`);
  });

  it("follows the release command of this run alone, not the idle one before it", () => {
    const release = (...tasks: ReturnType<typeof task>[]): Look => ({
      ...done,
      release: {
        service: service("release", { env: live, before: idle }),
        tasks: [...tasks, ...(done.release?.tasks ?? [])],
      },
    });
    const { lines } = stamp([
      release(),
      release(task("running", { env: live })),
      release(task("complete", { env: live, exit: 0, desired: "shutdown" })),
    ]);
    expect(lines).toEqual([`${RUN} running`, `${RUN} running`, `${RUN} released`]);
    rmSync(work, { recursive: true, force: true });
    const failed = stamp([
      release(task("failed", { env: live, exit: 137, desired: "shutdown" })),
      release(task("rejected", { env: live, desired: "shutdown" })),
    ]);
    expect(failed.lines).toEqual([`${RUN} failed release 137`, `${RUN} failed release -`]);
  });

  it("says nothing for answers it can't read", () => {
    const broken = { service: `<html>${SECRET}`, tasks: [] };
    const { lines } = stamp([{}, { release: broken, "db-init": broken, db: broken }], "bbb\n");
    // Nothing was written, so the file has its one line.
    expect(lines).toEqual(["bbb", "bbb"]);
  });
});

describe("what swarm-status passes for a deploy in stages", () => {
  const caddyfile = configs.find(({ path }) => path.endsWith("swarm-status"))?.content ?? "";

  it("is the reads of the services the stage waits for, by name, and their own tasks", () => {
    expect(/^\t\tpath \/services\/(.*)$/m.exec(caddyfile)?.[1]).toBe(
      ["app", "db", "db-init", "release"].map((name) => `opscrew-shop_${name}`).join(" /services/"),
    );
    const queries = /^\t\tvars \{http\.request\.uri\.query\} (.*)$/m.exec(caddyfile)?.[1] ?? "";
    const named = queries
      .split(" ")
      .map((query) => JSON.parse(decodeURIComponent(query.replace("filters=", ""))));
    expect(named).toEqual([
      { service: { "opscrew-shop_app": true }, "desired-state": { running: true } },
      ...["db", "db-init", "release"].map((name) => ({
        service: { [`opscrew-shop_${name}`]: true },
      })),
    ]);
    // The stamp asks with exactly these.
    for (const query of queries.split(" ").slice(1)) {
      const name = /opscrew-shop_[a-z-]+/.exec(query)?.[0] ?? "";
      expect(loop).toContain(query.replace(name, "opscrew-shop_$1"));
    }
    expect(caddyfile).toContain("respond 403");
  });
});
