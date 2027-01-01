/**
 * The rebuild of an existing PostgreSQL onto the pgvector image (045, T4508): eligibility, the
 * read-only look's parsing, the production plan and its hash, through `postgresExtensionsStep`
 * (provision's real entry point) and `runProvision`, with a fake server shell.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { findExecutable, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  EARLIER_POSTGRES_PINS,
  IMAGES,
  type RenderedFile,
  runtimeDir,
  serverDeployCondition,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type PostgresExtension } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { generatedValuesFile } from "../shared/app-secrets";
import { clearPoolRecord, writePoolRecord } from "../shared/pool-record";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  MemoryReporter,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { followingPlans } from "./more-plans";
import { postgresExtensionsStep } from "./postgres-extensions";
import {
  factRefusals,
  pinDigest,
  type RebuildContext,
  rebuildPaths,
  rebuildRefusals,
} from "./postgres-rebuild";
import { PG17_DATA_DIR, parseRebuildLook, rebuildProbeScript } from "./postgres-rebuild-host";
import { postgresRelease } from "./postgres-rebuild-release";
import { rehearsalFailure } from "./postgres-rebuild-remote";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const MIB = 1024 * 1024;
/** What `postgres:17-alpine` was in a release before this one. */
const EARLIER = EARLIER_POSTGRES_PINS[0] ?? "";
/** This release's image under the tag 0.2.18 pinned it by. */
const EARLIER_TAG = EARLIER_POSTGRES_PINS.at(-1) ?? "";
const CONTAINER = "a".repeat(64);
const IMAGE_ID = `sha256:${"b".repeat(64)}`;

function makePlan(
  o: {
    extensions?: readonly PostgresExtension[];
    logins?: boolean;
    version?: string;
    pooler?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    services: base.services.map((service) =>
      service.kind === "postgres"
        ? {
            ...service,
            version: o.version ?? "17",
            options: {
              ...(o.logins === false ? {} : { logins: "separate" }),
              extensions: [...(o.extensions ?? ["vector"])],
              ...(o.pooler === true ? { pooler: "pgbouncer" } : {}),
            },
          }
        : service,
    ),
  });
}

/** This environment's generated values after 047's switch, and with `recorded` extensions. */
function keptValues(o: { owner?: boolean; recorded?: string[] } = {}) {
  return {
    dbPassword: fakeSecret("generic-password", "db"),
    ...(o.owner === false
      ? {}
      : {
          services: {
            db: {
              "owner-password": fakeSecret("generic-password", "owner"),
              "runtime-password": fakeSecret("generic-password", "runtime"),
            },
          },
        }),
    ...(o.recorded === undefined ? {} : { postgresExtensions: { db: o.recorded } }),
  };
}

/** What a load says it left out of the database. */
const LEFT_OUT =
  "OpsCrew left out of the database in PostgreSQL localhost: the connection limit of 0, which would keep the app out. The database has no limit now.";

type LookValue = string | readonly string[];

/** What the look prints on a server on the rebuild's path, with `over` replacing keys. */
function lookOutput(plan: DeployPlan, over: Record<string, LookValue | undefined> = {}): string {
  const base: Record<string, LookValue> = {
    containers: "1",
    container: CONTAINER,
    image: IMAGE_ID,
    digest: [`postgres@${pinDigest(IMAGES.postgres.ref)}`],
    arch: "amd64",
    mount: [`bind /srv/data/${plan.app.name}/db ${PG17_DATA_DIR}`],
    dataVersion: "17",
    serverVersionNum: "170006",
    locale: "UTF8|en_US.utf8|en_US.utf8|c|",
    role: ["app", "app_owner", "app_runtime"],
    otherRoles: "0",
    otherDatabases: "0",
    postgresObjects: "0",
    templateObjects: "0",
    roleSettings: "0",
    tablespaces: "0",
    slots: "0",
    senders: "0",
    prepared: "0",
    subscriptions: "0",
    sizeBytes: String(300 * MIB),
    databaseOwner: "app_owner",
    client: ["app_runtime", "app_runtime"],
    extension: ["plpgsql"],
    eventTriggers: "0",
    publications: "0",
    publicOwner: "app_owner",
    freeKb: String(20 * 1024 * 1024),
    candidate: "absent",
    dump: "absent",
  };
  const merged: Record<string, LookValue> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return Object.entries(merged)
    .flatMap(([key, value]) =>
      typeof value === "string" ? [`${key}=${value}`] : value.map((v) => `${key}=${v}`),
    )
    .join("\n");
}

/** A fake shell on the app's server that answers every command with `stdout`, recording them. */
function fakeRemote(stdout: (command: string) => string, exit = 0, stderr = "") {
  const commands: string[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.10",
    run: async (command, options) => {
      command = options?.input ?? command;
      commands.push(command);
      return { exitCode: exit, stdout: stdout(command), stderr };
    },
  };
  return { remote, commands };
}

function rebuildContext(
  remote: RemoteExec,
  o: { planOnly?: boolean; environment?: string } = {},
): RebuildContext & { reporter: MemoryReporter } {
  return {
    planOnly: o.planOnly ?? true,
    environment: o.environment ?? "prod",
    remote: async () => remote,
    reporter: new MemoryReporter(),
    redact: (text) => text,
    command: "opscrew provision",
  };
}

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function depsWith(kept: object) {
  const deps = await createTestPhaseDeps();
  roots.push(deps.paths.root);
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  const text = `${JSON.stringify(kept)}\n`;
  await writeFile(generatedValuesFile(deps), text);
  return { deps, text };
}

/** Has data: `neverRan` finds none of the services empty. */
const HAS_DATA = { neverRan: async () => [] as string[] };

/** Words no part of the look may hold: it starts, stops, writes and changes nothing. */
const MUTATING = [
  "docker run",
  "docker compose",
  "docker stop",
  "docker start",
  "docker rm",
  "docker create",
  "rm -",
  "mkdir",
  "pg_dump",
  "pg_restore",
  "DROP ",
  "CREATE ",
  "ALTER ",
  "INSERT ",
  "UPDATE ",
  "DELETE ",
  "TRUNCATE",
  "GRANT ",
  "REVOKE ",
  "PGPASSWORD",
  "Config.Env",
];

async function planFor(
  plan: DeployPlan,
  over: Record<string, LookValue | undefined> = {},
  o: { environment?: string; recorded?: string[] } = {},
) {
  const { deps } = await depsWith(keptValues({ recorded: o.recorded ?? [] }));
  const { remote } = fakeRemote(() => lookOutput(plan, over));
  const rebuild = await postgresExtensionsStep(deps, plan, {
    command: "opscrew provision",
    snapshot: HAS_DATA,
    rebuild: rebuildContext(remote, { environment: o.environment ?? "prod" }),
  });
  if (rebuild === undefined) throw new Error("No rebuild plan.");
  return rebuild;
}

describe("the PostgreSQL rebuild's plan (T4508)", () => {
  it("holds manual image and rollback dispatches and rejects redistributing a migrated volume", () => {
    const plan = makePlan();
    const condition = serverDeployCondition(plan);
    expect(condition).toContain("((inputs.rollback || inputs.digest) && fromJSON(");
    expect(condition).toContain(".reason != 'postgres-rebuild'");
    const deployment = { ...plan.deployment, postgresDataGenerations: { db: "a".repeat(64) } };
    const checked = DeployPlanSchema.safeParse({
      ...plan,
      deployment,
      move: { service: "db", from: "app", to: "data", step: "started", copy: "dump" },
    });
    expect(checked.success).toBe(false);
    if (!checked.success)
      expect(
        checked.error.issues.some(
          (issue) => issue.path.join(".") === "deployment.postgresDataGenerations.db",
        ),
      ).toBe(true);
  });
  it("stages only the checked-in PostgreSQL image and mounts, and binds them and the commit to a separate approval", () => {
    const plan = makePlan();
    const security = ["no-new-privileges:true"];
    const app = { image: "example/app", labels: { example: "retained" }, security_opt: security };
    const db = {
      image: IMAGES.postgres.ref,
      volumes: [`/srv/data/${plan.app.name}/db:${PG17_DATA_DIR}`],
      env_file: ["db.env"],
      security_opt: security,
    };
    const old = stringify({ name: plan.app.name, services: { app, db } });
    const rehearsal = "a1".repeat(32),
      archive = "b2".repeat(32),
      commit = "c3".repeat(20);
    const stage = postgresRelease(plan, "db", rehearsal, archive, commit, old);
    expect(old).toMatch(/security_opt: \*\w+/);
    expect(stage.compose.text).toMatch(/security_opt: \*\w+/);
    const target = parse(stage.compose.text);
    expect(target.services.db.security_opt).toEqual(security);
    expect(target.services.app).toEqual(app);
    expect(target.services.db.env_file).toEqual(db.env_file);
    const sharedVolume = old.replace("    volumes:", "    volumes: &shared_data");
    expect(() => postgresRelease(plan, "db", rehearsal, archive, commit, sharedVolume)).toThrow(
      /committed database/,
    );
    expect(target.services.db.image).toBe(IMAGES.pgvector.ref);
    expect(target.services.db.volumes[0].bind.create_host_path).toBe(false);
    expect(parse(stage.plan.text).deployment.postgresDataGenerations).toEqual({ db: rehearsal });
    expect(postgresRelease(plan, "db", rehearsal, archive, "d4".repeat(20), old).hash).not.toBe(
      stage.hash,
    );
    expect(() =>
      postgresRelease(
        plan,
        "db",
        rehearsal,
        archive,
        commit,
        old.replace("/srv/data/", "/another/"),
      ),
    ).toThrow();
  });
  it("shows the plan with --plan-only after one read-only look, and changes nothing", async () => {
    const plan = makePlan();
    const { deps, text } = await depsWith(keptValues({ recorded: [] }));
    const { remote, commands } = fakeRemote(() => lookOutput(plan));
    const context = rebuildContext(remote);
    const rebuild = await postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: HAS_DATA,
      rebuild: context,
    });
    expect(rebuild?.summary).toMatchObject({ phase: "rehearsal", minutes: 11 });
    expect(rebuild?.hash).toMatch(/^[0-9a-f]{64}$/);
    const shown = context.reporter.text();
    const paths = rebuildPaths(plan, { name: "db" });
    expect(shown).toContain(`Rebuild hash: ${rebuild?.hash}`);
    expect(shown).toContain(pinDigest(IMAGES.pgvector.ref));
    expect(shown).toContain(pinDigest(IMAGES.postgres.ref));
    expect(shown).toContain(paths.candidate);
    expect(shown).toContain(paths.dump);
    expect(shown).toContain(CONTAINER.slice(0, 12));
    expect(shown).toMatch(/remounting the old volume loses those writes/);
    expect(shown).toMatch(/Cost:/);
    expect(shown).toMatch(/online rehearsal takes about 11 minutes/);
    expect(shown).toMatch(/put its `extensions` back to none/);
    expect(shown).not.toContain(fakeSecret("generic-password", "owner"));
    // One look, and nothing in it changes anything.
    expect(commands).toHaveLength(1);
    const [command = ""] = commands;
    expect(command.startsWith("sh -c ")).toBe(true);
    for (const word of MUTATING) expect(command).not.toContain(word);
    expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(text);
  });

  it("classifies rehearsal failure phases without relaying raw database or container output", () => {
    for (const [marker, description] of [
      ["dump", "dumping"],
      ["candidate-start", "starting"],
      ["restore", "restoring"],
      ["verify", "roles and extensions"],
    ]) {
      const message = rehearsalFailure(
        `private server diagnostic with a row\nopscrew-rehearsal:${marker}\n`,
      );
      expect(message).toContain(description);
      expect(message).not.toContain("private");
    }
    expect(rehearsalFailure("opscrew-rehearsal:unknown")).toMatch(/did not report/);
    expect(rehearsalFailure("opscrew-rehearsal:dump\nopscrew-rehearsal:verify")).toMatch(
      /did not report/,
    );
    expect(rehearsalFailure("", true)).toContain("timed out");
  });

  it("takes a database an earlier release set up, naming the digest it runs", async () => {
    const plan = makePlan();
    const old = await planFor(plan, { digest: [`postgres@${pinDigest(EARLIER)}`] });
    expect(old.lines.join("\n")).toContain(`of postgres:17-alpine (${pinDigest(EARLIER)}, amd64)`);
    expect(old.lines.join("\n")).not.toContain(pinDigest(IMAGES.postgres.ref));
    expect(old.hash).not.toBe((await planFor(plan)).hash);
    // One 0.2.18 set up, whose image this release pins by another tag: its rehearsal's hash stays.
    const current = await planFor(plan, { digest: [`postgres@${pinDigest(EARLIER_TAG)}`] });
    expect(current.lines.join("\n")).toContain(
      `of postgres:17-alpine (${pinDigest(EARLIER_TAG)}, amd64)`,
    );
  });

  it("binds a root-owned data parent's rehearsal to a private app and service namespace", async () => {
    const plan = makePlan();
    const legacy = await planFor(plan);
    const rootOwned = await planFor(plan, { layout: "private", privateParent: "1:2:1000:750" });
    expect(
      (await planFor(plan, { layout: "private", privateParent: "1:3:1000:750" })).hash,
    ).not.toBe(rootOwned.hash);
    expect(rootOwned.hash).not.toBe(legacy.hash);
    expect(rootOwned.lines.join("\n")).toContain(
      `/srv/data/.opscrew-rebuild.${plan.app.name}.db/source.dump`,
    );
    await expect(planFor(plan, { layout: "conflict" })).rejects.toThrow(/both candidate locations/);
    await expect(planFor(plan, { layout: "unavailable" })).rejects.toThrow(
      /private rehearsal directory/,
    );
  });

  it("shows the plan and refuses to rehearse without an approval gate", async () => {
    const plan = makePlan();
    const { deps, text } = await depsWith(keptValues({ recorded: [] }));
    const { remote, commands } = fakeRemote(() => lookOutput(plan));
    const context = rebuildContext(remote, { planOnly: false });
    const run = postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: HAS_DATA,
      rebuild: context,
    });
    await expect(run).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    await expect(run).rejects.toThrow(/requires approval.*Nothing was changed/);
    expect(context.reporter.text()).toMatch(/Rebuild hash: [0-9a-f]{64}/);
    expect(commands).toHaveLength(1);
    expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(text);
  });

  it("binds the hash to every safety-critical fact and leaves volatile measurements out", async () => {
    const plan = makePlan();
    const hash = (await planFor(plan)).hash;
    expect((await planFor(plan)).hash).toBe(hash);
    // Measured again before any change, so not bound.
    for (const over of [
      { sizeBytes: String(900 * MIB) },
      { freeKb: String(40 * 1024 * 1024) },
      { client: ["app_runtime", "other"] },
      { client: undefined },
      { serverVersionNum: "170007" },
    ]) {
      expect((await planFor(plan, over)).hash).toBe(hash);
    }
    // Each identity or value the rebuild depends on changes it.
    for (const over of [
      { container: "c".repeat(64) },
      { image: `sha256:${"d".repeat(64)}` },
      { arch: "arm64" },
      { locale: "UTF8|en_US.utf8|en_US.utf8|c|1.2" },
    ]) {
      expect((await planFor(plan, over)).hash).not.toBe(hash);
    }
    expect((await planFor(plan, {}, { environment: "staging" })).hash).not.toBe(hash);
    expect((await planFor(makePlan({ extensions: ["vector", "pg_trgm"] }))).hash).not.toBe(hash);
    // A contrib extension the database had before, kept, is part of the source.
    const withTrgm = makePlan({ extensions: ["vector", "pg_trgm"] });
    const kept = await planFor(
      withTrgm,
      { extension: ["pg_trgm", "plpgsql"] },
      { recorded: ["pg_trgm"] },
    );
    expect(kept.hash).not.toBe((await planFor(withTrgm)).hash);
  });

  it.each([
    [{ containers: "0" }, /0 containers of db run/],
    [{ containers: "2" }, /2 containers of db run/],
    [
      { digest: [`postgres@sha256:${"e".repeat(64)}`] },
      /doesn't run the .* image this or an earlier release/,
    ],
    [{ mount: [`volume db_data ${PG17_DATA_DIR}`] }, /isn't the folder .* bind-mounted/],
    [{ mount: [`bind /srv/data/other/db ${PG17_DATA_DIR}`] }, /isn't the folder/],
    [{ dataVersion: "16" }, /not 17/],
    [{ locale: "UTF8|C|C|c|" }, /locale is C\/C/],
    [{ locale: "UTF8|en-US|en-US|i|153.120" }, /provider i/],
    [{ role: ["app", "app_owner"] }, /lacks some of the logins/],
    [{ otherRoles: "1" }, /1 other logins or roles/],
    [{ otherDatabases: "1" }, /1 other databases/],
    [{ tablespaces: "1" }, /tablespaces/],
    [{ slots: "1" }, /replication slots/],
    [{ prepared: "2" }, /2 prepared transactions/],
    [{ subscriptions: "1" }, /subscriptions/],
    [{ publications: "1" }, /publications/],
    [{ eventTriggers: "1" }, /event triggers/],
    [{ databaseOwner: "app" }, /isn't owned by app_owner/],
    [{ extension: ["hstore", "plpgsql"] }, /extensions OpsCrew didn't record \(hstore\)/],
    [{ candidate: "present" }, /candidate's folder exists/],
    [{ dump: "present" }, /dump exists/],
    [{ freeKb: String(1024 * 1024) }, /1\.0 GiB free/],
  ] as const)("refuses facts off the path (%o) with nothing changed", async (over, reason) => {
    const plan = makePlan();
    const { deps, text } = await depsWith(keptValues({ recorded: [] }));
    const { remote } = fakeRemote(() => lookOutput(plan, over));
    const context = rebuildContext(remote);
    const run = postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: HAS_DATA,
      rebuild: context,
    });
    await expect(run).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(run).rejects.toThrow(reason);
    await expect(run).rejects.toThrow(/Nothing was changed/);
    expect(context.reporter.text()).not.toContain("Rebuild hash");
    expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(text);
  });

  it("keeps the refusal, without a look, for a change off the path", async () => {
    const cases: [DeployPlan, object, RegExp][] = [
      // 047's switch isn't done: the owner's password isn't kept.
      [makePlan(), keptValues({ owner: false, recorded: [] }), /separate logins yet/],
      [makePlan({ version: "16" }), keptValues({ recorded: [] }), /PostgreSQL 16/],
      [makePlan({ pooler: true }), keptValues({ recorded: [] }), /PgBouncer/],
      // Switching to PostGIS is an image switch not covered by the pgvector rebuild.
      [makePlan({ extensions: ["postgis"] }), keptValues({ recorded: [] }), /^((?!rebuild).)*$/s],
      // Already on PostGIS (not the stock PostgreSQL image) switching to vector.
      [
        makePlan({ extensions: ["vector"] }),
        keptValues({ recorded: ["postgis"] }),
        /doesn't run the stock PostgreSQL image/,
      ],
      [
        makePlan({ extensions: ["vector"] }),
        keptValues({ recorded: ["pg_trgm"] }),
        /removes pg_trgm/,
      ],
    ];
    for (const [plan, kept, hint] of cases) {
      const { deps, text } = await depsWith(kept);
      const { remote, commands } = fakeRemote(() => lookOutput(plan));
      const run = postgresExtensionsStep(deps, plan, {
        command: "opscrew provision",
        snapshot: HAS_DATA,
        rebuild: rebuildContext(remote),
      });
      await expect(run).rejects.toThrow(
        /db already has data.*can't make this extension change.*keep `extensions` as it was/i,
      );
      await expect(run).rejects.toSatisfy((error: { hint?: string }) =>
        hint.test(error.hint ?? ""),
      );
      expect(commands).toEqual([]);
      expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(text);
    }
  });

  it("refuses while servers on demand that left the plan may exist, and plans it once they are gone (100, T10021)", async () => {
    const plan = makePlan();
    const { deps, text } = await depsWith(keptValues({ recorded: [] }));
    await writePoolRecord(deps.paths, POOL_RECORD);
    const { remote, commands } = fakeRemote(() => lookOutput(plan));
    const run = () =>
      postgresExtensionsStep(deps, plan, {
        command: "opscrew provision",
        snapshot: HAS_DATA,
        rebuild: rebuildContext(remote),
      });
    await expect(run()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("Nothing was changed."),
      hint: expect.stringContaining(
        "servers created on demand that left the plan aren't known to be deleted yet, and the rebuild covers one server",
      ),
    });
    expect(commands).toEqual([]);
    expect(await readFile(generatedValuesFile(deps), "utf8")).toBe(text);

    await clearPoolRecord(deps.paths);
    expect((await run())?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("names every reason a plan is off the path", () => {
    const plan = makePlan({ version: "16", pooler: true });
    const service = plan.services.find((s) => s.kind === "postgres");
    if (service === undefined) throw new Error("No PostgreSQL in the test plan.");
    // Only the target's provider matters here.
    const portainer = {
      ...plan,
      target: { ...plan.target, provider: "portainer" },
    } as unknown as DeployPlan;
    const reasons = rebuildRefusals(
      portainer,
      { service, recorded: ["hstore"], planned: ["vector"] },
      { ownerKept: false, others: 1 },
    );
    expect(reasons.join("\n")).toMatch(/runs on portainer/);
    expect(reasons.join("\n")).toMatch(/other databases' extensions change/);
    expect(reasons.join("\n")).toMatch(/PostgreSQL 16/);
    expect(reasons.join("\n")).toMatch(/separate logins yet/);
    expect(reasons.join("\n")).toMatch(/PgBouncer/);
    expect(reasons.join("\n")).toMatch(/removes hstore/);
    const on = makePlan();
    const onService = on.services.find((s) => s.kind === "postgres");
    if (onService === undefined) throw new Error("No PostgreSQL in the test plan.");
    const change = { service: onService, recorded: [], planned: ["vector"] };
    expect(rebuildRefusals(on, change, { ownerKept: true, others: 0 })).toEqual([]);
    expect(rebuildRefusals(on, change, { ownerKept: false, others: 0 })).toHaveLength(1);
    // Copies on demand are in no list of servers (100, T10017).
    expect(
      rebuildRefusals(withCreatedCopies(on), change, { ownerKept: true, others: 0 }).join(),
    ).toMatch(/created on demand \(web-9 and job-9\)/);
  });

  it("reads the look's output strictly and never quotes it", () => {
    const plan = makePlan();
    expect(parseRebuildLook("db", "containers=0\n")).toEqual({ containers: 0 });
    const look = parseRebuildLook("db", lookOutput(plan));
    expect(look.facts?.clients).toEqual({ app_runtime: 2 });
    expect(look.facts?.freeBytes).toBe(20 * 1024 * 1024 * 1024);
    expect(
      factRefusals(look, {
        service: "db",
        source: rebuildPaths(plan, { name: "db" }).source,
        recorded: [],
      }),
    ).toEqual([]);
    for (const bad of [
      "no equals sign",
      `${lookOutput(plan)}\ncontainer=${CONTAINER}`,
      lookOutput(plan, { container: "not-an-id" }),
      lookOutput(plan, { sizeBytes: "-1" }),
      lookOutput(plan, { candidate: undefined }),
      lookOutput(plan, { mount: [`bind /srv/data/with space/db ${PG17_DATA_DIR}`] }),
    ]) {
      expect(() => parseRebuildLook("db", bad)).toThrow(/not what OpsCrew expects/);
      try {
        parseRebuildLook("db", bad);
      } catch (error) {
        expect(String(error)).not.toContain("no equals sign");
      }
    }
  });

  it("reports a failed look without lines that can quote data", async () => {
    const plan = makePlan();
    const { deps } = await depsWith(keptValues({ recorded: [] }));
    const { remote } = fakeRemote(
      () => "",
      3,
      "psql: error: something failed\nDETAIL:  Key (email)=(someone@example.com) exists.\n",
    );
    const run = postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: HAS_DATA,
      rebuild: rebuildContext(remote),
    });
    await expect(run).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    await expect(run).rejects.toThrow(/psql: error: something failed.*Nothing was changed/s);
    await expect(run).rejects.not.toThrow(/someone@example\.com/);
  });

  it("refuses names and paths it doesn't write before anything runs", () => {
    const target = {
      app: "shop",
      service: "db",
      dataDir: "/srv/data/shop/db",
      candidate: "/srv/data/shop/db.pgvector-17",
      dump: "/srv/data/shop/.opscrew-rebuild-db.dump",
    };
    expect(rebuildProbeScript(target)).toContain("com.docker.compose.service=db");
    expect(() => rebuildProbeScript({ ...target, app: "shop; rm -rf /" })).toThrow();
    expect(() => rebuildProbeScript({ ...target, candidate: "/srv/$(id)" })).toThrow();
  });
});

describe.skipIf(!findExecutable("git"))("runProvision with a PostgreSQL rebuild (T4508)", () => {
  async function provisionProject(
    plan: DeployPlan,
    kept: object,
    output: (command: string) => string,
    approve = true,
    stderr = "",
  ) {
    const created = await createProject(plan);
    await created.git(created.root, "add", "opscrew/plan.yaml");
    await created.git(created.root, "commit", "-q", "-m", "plan");
    const handler = new ScriptedApprovalHandler((request) => ({
      approved: approve,
      ...(approve && request.confirmPhrase ? { confirmation: request.confirmPhrase } : {}),
    }));
    const deps = await createTestPhaseDeps({
      root: created.root,
      env: { ...process.env, OPSCREW_HOME: join(created.root, ".home-opscrew") },
      runner: projectRunner(),
      approvalHandler: handler,
    });
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    const keptText = `${JSON.stringify(kept)}\n`;
    await writeFile(generatedValuesFile(deps), keptText);
    const github = new FakeGitHub();
    const shell = fakeRemote(output, 0, stderr);
    let snapshots = 0;
    const services: ProvisionServices = {
      github,
      postgresRebuildRemote: async () => shell.remote,
      snapshot: {
        neverRan: async () => [],
        take: async () => {
          snapshots++;
        },
      },
    };
    return {
      created,
      deps,
      handler,
      github,
      services,
      keptText,
      shell,
      snapshots: () => snapshots,
    };
  }

  it.each([
    "reconcile",
    "changed helper",
    "cancel",
    "concurrent rotation",
    "private",
    "cancel earlier image",
    "private earlier image",
    "cancel earlier tag",
    "private earlier tag",
  ])(
    "stages an actual Git release and resumes from the server checkpoint (%s)",
    async (name) => {
      const mode = name.replace(/ earlier (image|tag)$/, "");
      const image = name.endsWith(" image")
        ? EARLIER
        : name.endsWith(" tag")
          ? EARLIER_TAG
          : IMAGES.postgres.ref;
      const plan = makePlan();
      const checksum = "b".repeat(64),
        appId = "c".repeat(64);
      const composePath = `${runtimeDir(plan)}/compose.yaml`,
        planPath = "opscrew/plan.yaml";
      const source = stringify({
        name: plan.app.name,
        services: {
          db: {
            image,
            volumes: [`/srv/data/${plan.app.name}/db:${PG17_DATA_DIR}`],
          },
          app: { image: "example/app" },
        },
      });
      const helper = "opscrew/deploy-steps/deploy-start.sh";
      const attributes = "opscrew/deploy-steps/.gitattributes";
      const helpers = { [helper]: "set -eu\n", [attributes]: "*.sh text eol=lf\n" };
      const workflow = [
        "jobs:",
        "  deploy:",
        "    if: " + JSON.stringify(serverDeployCondition(plan)),
        "    steps:",
        "      - run: |",
        '          exec bash -e "$GITHUB_WORKSPACE/' + helper + '"',
        "",
      ].join("\n");
      let activation = "",
        hostRecord = "absent",
        afterRecovery = false;
      const s = await provisionProject(
        plan,
        keptValues({ recorded: [] }),
        (cmd) => {
          if (cmd.includes("p=.opscrew-postgres-release.json") && cmd.includes("else echo absent"))
            return hostRecord;
          if (cmd.includes("p=.opscrew-postgres-release.json") && cmd.includes("actual=absent")) {
            const data = cmd.match(/printf %s '?([a-zA-Z0-9+/=]+)'? \| base64 -d/);
            hostRecord = data?.[1] ? Buffer.from(data[1], "base64").toString("utf8") : "absent";
            return hostRecord === "absent" ? "absent" : sha256Hex(hostRecord);
          }
          if (cmd.includes("on_exit()") && cmd.includes("advance forward"))
            return afterRecovery ? `window ${activation} live` : "simulated connection loss";
          if (cmd.includes('echo "space $free $used"'))
            return `app ${appId} unless-stopped 0\ndb ${CONTAINER} unless-stopped 0\nspace 15000000 10000${mode === "private" ? "\nconfig 70 70 7:8:600 " + "6".repeat(64) + " " + "7".repeat(64) : ""}`;
          if (
            cmd.includes('cat "$p/receipt"') ||
            (cmd.includes('uid="$(id -u)"') && !cmd.includes("containers=$n"))
          )
            return checksum;
          if (cmd.startsWith("sha256sum ")) return sha256Hex(source);
          return lookOutput(plan, {
            digest: [`postgres@${pinDigest(image)}`],
            candidate: "present",
            dump: "present",
            ...(mode === "private" ? { layout: "private", privateParent: "1:2:1000:750" } : {}),
          });
        },
        true,
        `ERROR: a row of data\n${LEFT_OUT}\n`,
      );
      const { root, git } = s.created;
      const commit = async () => {
        await git(
          root,
          "add",
          "--",
          composePath,
          planPath,
          plan.cicd.workflowPath,
          helper,
          attributes,
        );
        await git(root, "commit", "-qm", "fixture release");
        await git(root, "push", "-q", "origin", "main");
        return git(root, "rev-parse", "HEAD");
      };
      await mkdir(dirname(join(root, helper)), { recursive: true });
      for (const [path, bytes] of Object.entries(helpers)) await writeFile(join(root, path), bytes);
      await git(root, "add", "--", helper, attributes);
      await mkdir(dirname(join(root, composePath)), { recursive: true });
      await mkdir(dirname(join(root, plan.cicd.workflowPath)), { recursive: true });
      await writeFile(join(root, composePath), source);
      await writeFile(join(root, plan.cicd.workflowPath), workflow);
      if (mode === "cancel") {
        const originalPlan = await readFile(s.deps.paths.files.plan, "utf8");
        let seen = 0;
        const marked = originalPlan.replace(/: true$/gm, (match) => {
          seen++;
          if (seen === 1) return ": &enabled true";
          return seen === 2 ? ": *enabled" : match;
        });
        expect(marked).toContain(": *enabled");
        expect(parse(marked)).toEqual(parse(originalPlan));
        await writeFile(s.deps.paths.files.plan, marked);
      }
      const original = await commit();
      const files = new Map<string, Record<string, string>>([
        [
          original,
          {
            [composePath]: source,
            [plan.cicd.workflowPath]: workflow,
            [planPath]: await readFile(s.deps.paths.files.plan, "utf8"),
            ...helpers,
          },
        ],
      ]);
      const github = Object.assign(s.github, {
        fileText: async (_owner: string, _repo: string, path: string, ref: string) =>
          files.get(ref)?.[path],
      });
      const vectorHelper = "set -eu\n# configured vector snapshot and restore\n";
      const services = {
        ...s.services,
        github,
        sleep: async () => {},
        postgresWorkflowFiles: (p: DeployPlan): RenderedFile[] => [
          { path: p.cicd.workflowPath, content: workflow, kind: "workflow" },
          { path: attributes, content: helpers[attributes], kind: "runtime" },
          {
            path: helper,
            content: p.services
              .find((x) => x.kind === "postgres")
              ?.options.extensions?.includes("vector")
              ? vectorHelper
              : helpers[helper],
            kind: "runtime",
          },
        ],
      };
      const show = () => runProvision(s.deps, { services, planOnly: true });
      const stage = await show();
      expect(stage.postgresRebuildSummary?.phase).toBe("staging");
      expect(followingPlans(stage)).toEqual([
        { plan: "the PostgreSQL cutover", certain: true },
        { plan: "provision's other plans", certain: false, when: "if anything else has to change" },
      ]);
      expect(stage.postgresRebuildPlanHash).toMatch(/^[a-f0-9]{64}$/);
      if (mode === "concurrent rotation") {
        const real = github.createRepoVariableIfAbsent.bind(github);
        const rotation = {
          reason: "rotation",
          since: "2026-11-01T00:00:00Z",
          hash: "4".repeat(64),
        };
        github.createRepoVariableIfAbsent = async (...args) => {
          const result = await real(...args);
          github.variables.set(
            "OPSCREW_DEPLOY_PAUSED",
            JSON.stringify({ [plan.app.name + "/" + s.deps.paths.environment]: rotation }),
          );
          return result;
        };
        await expect(runProvision(s.deps, { services })).rejects.toThrow("Another operation");
        expect(github.variables.size).toBe(1);
        expect(await readFile(join(root, composePath), "utf8")).toBe(source);
        return;
      }
      expect((await runProvision(s.deps, { services })).postgresReleaseStaged).toBe(true);
      if (mode === "reconcile") github.variables.delete("OPSCREW_DEPLOY_PAUSED");
      const newPlan = await readFile(s.deps.paths.files.plan, "utf8");
      const newCompose = await readFile(join(root, composePath), "utf8");
      expect(parse(newCompose).services.db.image).toBe(IMAGES.pgvector.ref);
      if (mode === "private")
        expect(parse(newPlan).deployment.postgresDataGenerations.db).toMatch(
          /^private-[0-9a-f]{64}$/,
        );
      expect((await show()).postgresCutover).toBeUndefined();
      expect(await readFile(join(root, helper), "utf8")).toBe(vectorHelper);
      const merged = await commit();
      files.set(merged, {
        [composePath]: newCompose,
        [plan.cicd.workflowPath]: workflow,
        [planPath]: newPlan,
        ...helpers,
        [helper]: vectorHelper,
      });
      if (mode === "cancel") {
        await rm(join(s.deps.paths.projectHomeDir, "pending_postgres_rebuild.json"));
        const cancel = (planOnly: boolean) =>
          runProvision(s.deps, { services, planOnly, cancelPostgresRebuild: true });
        const preview = await cancel(true);
        const others = {
          plan: "provision's other plans",
          certain: false,
          when: "if anything else has to change",
        };
        // Its second plan asks for an approval of its own, and nothing follows that one.
        expect(followingPlans(preview)).toEqual([
          { plan: "the plan that lets the deploys go on", certain: true },
          others,
        ]);
        expect(preview.postgresRebuildPlanHash).not.toBe(stage.postgresRebuildPlanHash);
        expect((await cancel(false)).postgresReleaseStaged).toBe(true);
        expect(await github.getRepoVariable("acme", "shop", "OPSCREW_DEPLOY_PAUSED")).toBeDefined();
        expect(await readFile(join(root, helper), "utf8")).toBe(helpers[helper]);
        const reverted = await commit();
        const revertedPlan = await readFile(s.deps.paths.files.plan, "utf8");
        files.set(reverted, {
          [composePath]: source,
          [plan.cicd.workflowPath]: workflow,
          [planPath]: revertedPlan,
          ...helpers,
        });
        expect(revertedPlan).toContain(": *enabled");
        expect(parse(revertedPlan).deployment.postgresDataGenerations).toBeUndefined();
        const resume = await cancel(true);
        expect(resume.postgresRebuildPlanHash).not.toBe(preview.postgresRebuildPlanHash);
        expect(followingPlans(resume)).toEqual([others]);
        await cancel(false);
        // The guards look for the image the original runs.
        const guards = s.shell.commands.filter((cmd) => cmd.includes(`{{.Config.Image}}' "$id"`));
        expect(guards.length).toBeGreaterThan(0);
        for (const guard of guards) expect(guard).toContain(`postgres@${pinDigest(image)}`);
        expect(
          await github.getRepoVariable("acme", "shop", "OPSCREW_DEPLOY_PAUSED"),
        ).toBeUndefined();
        expect(hostRecord).toBe("absent");
        return;
      }
      const go = await show();
      expect(go.postgresCutover).toBe(true);
      expect(go.postgresRebuildSummary).toMatchObject({
        phase: "cutover",
        minutes: expect.any(Number),
      });
      activation = go.postgresRebuildPlanHash ?? "";
      expect(activation).not.toBe(stage.postgresRebuildPlanHash);
      await expect(runProvision(s.deps, { services })).rejects.toThrow("terminal state");
      // The copy, the fence and the recovery run and expect the source's own image only.
      const cutover = s.shell.commands.find((cmd) => cmd.includes("advance forward")) ?? "";
      for (const digest of [IMAGES.postgres.ref, EARLIER].map(pinDigest)) {
        expect(cutover.includes(digest)).toBe(digest === pinDigest(image));
      }
      // The container keeps the tag it was created with, which another release may have changed.
      expect(cutover).toContain(`postgres@${pinDigest(image)}`);
      await rm(join(s.deps.paths.projectHomeDir, "pending_postgres_rebuild.json"));
      if (mode === "changed helper") {
        await writeFile(join(root, helper), "different helper bytes\n");
        await git(root, "add", "--", helper);
      }
      await git(root, "commit", "--allow-empty", "-qm", "new release during window");
      await git(root, "push", "-q", "origin", "main");
      const descendant = await git(root, "rev-parse", "HEAD");
      files.set(descendant, {
        [composePath]: newCompose,
        [plan.cicd.workflowPath]: workflow,
        [planPath]: newPlan,
        ...helpers,
        [helper]: await readFile(join(root, helper), "utf8"),
      });
      const reconciled = await show();
      expect(reconciled.postgresRebuildPlanHash).not.toBe(activation);
      expect(reconciled.postgresRebuildSummary?.phase).toBe("recovery");
      afterRecovery = true;
      if (mode === "changed helper") {
        await expect(runProvision(s.deps, { services })).rejects.toThrow("remains fenced");
        expect(github.variables.size).toBeGreaterThan(0);
        expect(hostRecord).not.toBe("absent");
        return;
      }
      expect(s.deps.reporter.text()).not.toContain(LEFT_OUT);
      expect((await runProvision(s.deps, { services })).postgresActivated).toBe(true);
      expect(s.deps.reporter.text().split(LEFT_OUT)).toHaveLength(2);
      expect(s.deps.reporter.text()).not.toContain("a row of data");
      expect(s.handler.requests.at(-1)).toMatchObject({
        kind: "iac-apply",
        allowDestroy: true,
        confirmPhrase: plan.app.name,
        planHash: reconciled.postgresRebuildPlanHash,
      });
      expect(
        JSON.parse(await readFile(generatedValuesFile(s.deps), "utf8")).postgresDataGenerations,
      ).toEqual(parse(newPlan).deployment.postgresDataGenerations);
      expect(await github.getRepoVariable("acme", "shop", "OPSCREW_DEPLOY_PAUSED")).toBeUndefined();
      expect(github.variables.size).toBe(0);
    },
    // This exercises multiple real Windows Git commits and pushes to a temporary bare origin.
    30_000,
  );

  it("stops a --plan-only run at the rebuild's plan, with its hash and nothing changed", async () => {
    const plan = makePlan();
    const s = await provisionProject(plan, keptValues({ recorded: [] }), () => lookOutput(plan));
    const planBefore = await readFile(s.deps.paths.files.plan, "utf8");
    const result = await runProvision(s.deps, { planOnly: true, services: s.services });
    expect(result.applied).toBe(false);
    expect(result.postgresRebuildPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.deps.reporter.text()).toContain(`Rebuild hash: ${result.postgresRebuildPlanHash}`);
    expect(followingPlans(result)).toEqual([
      { plan: "the plan that stages the PostgreSQL release", certain: true },
      { plan: "the PostgreSQL cutover", certain: true },
      { plan: "provision's other plans", certain: false, when: "if anything else has to change" },
    ]);
    expect(s.shell.commands).toHaveLength(1);
    expect(await readFile(s.deps.paths.files.plan, "utf8")).toBe(planBefore);
    expect(await readFile(generatedValuesFile(s.deps), "utf8")).toBe(s.keptText);
    expect(s.github.secrets.size).toBe(0);
    expect(s.handler.requests.map((r: ApprovalRequest) => r.kind)).toEqual([]);
    expect(s.snapshots()).toBe(0);
  });

  it("keeps unrelated and stale plugin approvals from changing a populated database", async () => {
    const plan = makePlan();
    const s = await provisionProject(plan, keptValues({ recorded: [] }), () => lookOutput(plan));
    const stale = "8".repeat(64);
    for (const selected of [false, stale] as const) {
      await expect(
        runProvision(s.deps, {
          postgresRebuildHash: selected,
          approveHashes: [stale],
          services: s.services,
        }),
      ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    }
    expect(s.handler.requests).toHaveLength(0);
    expect(s.shell.commands.some((cmd) => cmd.includes("docker create"))).toBe(false);
    expect(s.snapshots()).toBe(0);
    expect(await readFile(generatedValuesFile(s.deps), "utf8")).toBe(s.keptText);
  });

  it("rehearses only the approved snapshot and leaves the source deployment unchanged", async () => {
    const plan = makePlan();
    let hash = "";
    const checksum = "7".repeat(64);
    const s = await provisionProject(
      plan,
      keptValues({ recorded: [] }),
      (command) =>
        command.includes("docker create") ? `prepared ${hash} ${checksum}` : lookOutput(plan),
      true,
      `ERROR: a row of data\n${LEFT_OUT}\n`,
    );
    const shown = await runProvision(s.deps, { planOnly: true, services: s.services });
    hash = shown.postgresRebuildPlanHash ?? "";
    const result = await runProvision(s.deps, {
      postgresRebuildHash: hash,
      approveHashes: [hash],
      services: s.services,
    });
    expect(result.postgresRebuildArchive).toBe(checksum);
    // What the load left out is shown, once, and nothing else of its output.
    expect(s.deps.reporter.text().split(LEFT_OUT)).toHaveLength(2);
    expect(s.deps.reporter.text()).not.toContain("a row of data");
    expect(s.handler.requests.map((r) => r.planHash)).toEqual([hash]);
    expect(s.shell.commands.filter((cmd) => cmd.includes("docker create"))).toHaveLength(1);
    expect(await readFile(generatedValuesFile(s.deps), "utf8")).toBe(s.keptText);
    expect(s.github.secrets.size).toBe(0);
    expect(s.snapshots()).toBe(0);
  });

  it("creates no candidate or dump if the operator declines the hash", async () => {
    const plan = makePlan();
    const s = await provisionProject(
      plan,
      keptValues({ recorded: [] }),
      () => lookOutput(plan),
      false,
    );
    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(s.shell.commands.some((cmd) => cmd.includes("docker create"))).toBe(false);
    expect(await readFile(generatedValuesFile(s.deps), "utf8")).toBe(s.keptText);
  });
});
