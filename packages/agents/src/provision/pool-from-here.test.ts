// Feature 100, T10021 (ADR 0042, amendment of 2026-12-23, point 16): deleting the servers on demand
// from this computer.
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandResult, PoolResource, RemoteExec } from "@opscrew/contracts";
import { canonicalJson, exists, OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readPoolFile, readPoolRecord, writePoolRecord } from "../shared/pool-record";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  createdServer,
  FakeServerPool,
  NO_ANSWER,
  NO_PROGRAM,
  POOL_ID,
  POOL_RECORD,
  recordedApp,
} from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  deleteCreatedServersFromHere,
  type PoolFromHereInput,
  planPoolDeletion,
  poolDeletionFile,
  poolMore,
  poolQuestion,
  readPoolHost,
  runPoolDeletion,
} from "./pool-from-here";

const POOL_TOKEN = fakeSecret("hcloud-token", "pool");
const COMMAND = "opscrew provision";

async function world(
  options: {
    resources?: readonly PoolResource[];
    app?: Partial<CommandResult>;
    env?: Record<string, string>;
    approve?: boolean;
    /** Use the provider's own client, built from the environment. */
    ownClient?: boolean;
    appDeleted?: boolean;
  } = {},
) {
  const handler = new ScriptedApprovalHandler(() => options.approve ?? true);
  const deps = await createTestPhaseDeps({
    env: options.env ?? { OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN },
    approvalHandler: handler,
  });
  await writePoolRecord(deps.paths, POOL_RECORD);
  const app = await recordedApp(deps.paths, options.app ?? NO_ANSWER);
  const pool = new FakeServerPool(
    options.resources ?? [...createdServer("web-9", 1), ...createdServer("job-9", 11)],
  );
  const slept: number[] = [];
  const input: PoolFromHereInput = {
    plan: testPlan({ deployed: true }),
    record: POOL_RECORD,
    command: COMMAND,
    appDeleted: options.appDeleted,
    services: {
      remote: app.remote,
      sleep: async (ms) => {
        slept.push(ms);
      },
      ...(options.ownClient === true ? {} : { serverPool: pool.open }),
    },
  };
  return { deps, handler, app, pool, input, slept };
}

const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("it went through");
    },
    (error: unknown) => error as OpsCrewError,
  );

/** The record while the program on a silent `app` may still make servers. */
const EMPTIED = { ...POOL_RECORD, emptied: true };

describe("deleteCreatedServersFromHere", () => {
  it("deletes what the approval named, and says that a silent app may make others", async () => {
    const w = await world();
    const approval = await deleteCreatedServersFromHere(w.deps, w.input);
    expect(approval.approved).toBe(true);
    expect(w.pool.deleted.sort()).toEqual(["job-9", "web-9"]);
    expect(await readPoolFile(w.deps.paths)).toEqual(EMPTIED);
    expect(w.deps.reporter.text()).toContain("mention them until app was seen without");

    const [request] = w.handler.requests;
    expect(request).toMatchObject({
      kind: "iac-apply",
      allowDestroy: true,
      confirmPhrase: "shop-prod",
      planHash: approval.planHash,
    });
    for (const text of [
      "server web-9 (cx23, nbg1, id 1)",
      "address of job-9 (id 12)",
      "for a whole month",
      "If app still runs somewhere, its program can make servers again",
      "delete the pool's token at Hetzner Cloud",
    ]) {
      expect(request?.details).toContain(text);
    }
    const said = JSON.stringify([w.handler.requests, w.deps.audit.entries, w.deps.reporter.text()]);
    expect(said).not.toContain(POOL_TOKEN);
  });

  // Another project of the user can have an app with the same name and environment.
  it("neither names nor deletes a server without the pool's id, whatever it is called", async () => {
    const w = await world({ resources: createdServer("web-9", 1) });
    w.pool.others = [...createdServer("web-9", 41), ...createdServer("job-9", 51)];
    await deleteCreatedServersFromHere(w.deps, w.input);
    expect(new Set(w.pool.opened)).toEqual(new Set([POOL_ID]));
    expect(w.pool.deleted).toEqual(["web-9"]);
    expect(w.pool.others).toHaveLength(4);
    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain("server web-9 (cx23, nbg1, id 1)");
    expect(details).not.toMatch(/id 41|id 51/);
  });

  it("deletes nothing without the pool's id, and names what the user has to look at", async () => {
    // Only the plan says that there was a pool: another computer made it, and app is lost with its id.
    const { poolId: _id, ...record } = POOL_RECORD;
    const w = await world({ resources: createdServer("web-9", 41) });
    const error = await caught(deleteCreatedServersFromHere(w.deps, { ...w.input, record }));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /doesn't know the id of shop's pool.*server web-9 \(id 41\).*Nothing was deleted/s,
      ),
      hint: expect.stringMatching(
        /`opscrew provision` on the computer that set.*delete the servers web-9 and job-9/s,
      ),
    });
    expect([w.pool.deleted, w.handler.requests]).toEqual([[], []]);
    // An empty project is the user's word, as ever.
    w.pool.resources = [];
    await deleteCreatedServersFromHere(w.deps, { ...w.input, record });
    expect(w.handler.requests).toMatchObject([
      { title: "Confirm that shop's servers on demand are gone", confirmPhrase: "shop-prod" },
    ]);
    expect(await readPoolFile(w.deps.paths)).toEqual({ ...record, emptied: true });
  });

  it("forgets the pool once app was seen without the program, or was deleted", async () => {
    for (const options of [{ app: NO_PROGRAM }, { appDeleted: true }]) {
      const w = await world(options);
      await deleteCreatedServersFromHere(w.deps, w.input);
      expect(w.pool.deleted.sort()).toEqual(["job-9", "web-9"]);
      expect(await readPoolFile(w.deps.paths)).toBe("gone");
      expect(w.app.commands.length > 0).toBe(options.appDeleted !== true);
    }
  });

  it("deletes nothing when it isn't approved, and prints what a script runs", async () => {
    const w = await world({ approve: false });
    w.input.scriptCommand = "opscrew destroy --confirm shop";
    const refused = await caught(deleteCreatedServersFromHere(w.deps, w.input));
    const [, hash] =
      /destroy --confirm shop --approve ([0-9a-f]{64}) --confirm shop-prod$/.exec(
        refused.hint ?? "",
      ) ?? [];
    expect(hash).toBe(w.handler.requests[0]?.planHash);
    // Saved under its hash, so `--approve` isn't taken for the infrastructure's plan.
    expect(await exists(poolDeletionFile(w.deps.paths, hash ?? ""))).toBe(true);
    w.input.scriptCommand = undefined;
    expect(await caught(deleteCreatedServersFromHere(w.deps, w.input))).toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("they go on costing money"),
      hint: expect.stringMatching(/opscrew provision --approve [0-9a-f]{64} --confirm shop-prod/),
    });
    expect(w.pool.deleted).toEqual([]);
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
  });

  it("doesn't take an empty first list for all gone: the user confirms it, typed", async () => {
    const refused = await world({ resources: [], app: NO_PROGRAM, approve: false });
    expect(await caught(deleteCreatedServersFromHere(refused.deps, refused.input))).toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("OpsCrew keeps its record of the servers on demand"),
    });
    expect(await readPoolRecord(refused.deps.paths)).toEqual(POOL_RECORD);

    const w = await world({ resources: [], app: NO_PROGRAM });
    await deleteCreatedServersFromHere(w.deps, w.input);
    const [request] = w.handler.requests;
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-prod" });
    for (const text of [
      "Hetzner Cloud lists no server, address or disk",
      "covers only the project of the token",
      "Look in Hetzner Cloud's console (https://",
      "no server named web-9 and job-9",
    ]) {
      expect(request?.details).toContain(text);
    }
    expect(w.pool.deleted).toEqual([]);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
  });

  it("refuses an empty list from a token that isn't the pool's alone", async () => {
    const w = await world({ resources: [], app: NO_PROGRAM });
    w.pool.probed = { ok: false, reason: `Token ${POOL_TOKEN} reads the server db.` };
    const error = await caught(deleteCreatedServersFromHere(w.deps, w.input));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/reads the server db.*web-9 and job-9 may still exist/),
      // Others may share the right project, and then this never ends by itself.
      hint: expect.stringMatching(
        /OPSCREW_CONTROLLER_HCLOUD_TOKEN.*project already.*id 0a1b2c3d4e5f\. Then delete \.opscrew\/pool\.json\.$/,
      ),
    });
    expect(error.message).not.toContain(POOL_TOKEN);
    expect(w.handler.requests).toEqual([]);
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
  });

  it("names what stays, what it costs and the command that goes on", async () => {
    const w = await world({ resources: createdServer("web-9", 1), app: NO_PROGRAM });
    w.pool.keeps.add("2");
    expect(await caught(deleteCreatedServersFromHere(w.deps, w.input))).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(
        /Left, .*: address of web-9 \(id 2\)\. .*7\.\d+.* for a whole/,
      ),
      hint: expect.stringContaining("Then run `opscrew provision` again"),
    });
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);

    // The next run goes on with the address alone.
    w.pool.keeps.clear();
    await deleteCreatedServersFromHere(w.deps, w.input);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
  });

  it("stops when the provider stops answering, and at once for a new server", async () => {
    const down = await world();
    down.pool.onList = (count) => {
      if (count > 0) throw new OpsCrewError("PROVIDER_ERROR", "HTTP 503");
    };
    expect((await caught(deleteCreatedServersFromHere(down.deps, down.input))).message).toContain(
      "HTTP 503",
    );
    expect(down.pool.deleted).toEqual([]);
    expect(await readPoolRecord(down.deps.paths)).toEqual(POOL_RECORD);

    const busy = await world({ resources: createdServer("web-9", 1) });
    busy.pool.onList = (count) => {
      if (count === 2) busy.pool.resources = createdServer("job-9", 21);
    };
    expect(await caught(deleteCreatedServersFromHere(busy.deps, busy.input))).toMatchObject({
      message: expect.stringContaining("something still makes servers with the pool's token"),
      hint: expect.stringContaining("delete the pool's token at Hetzner Cloud"),
    });
    expect(busy.pool.deleted).toEqual(["web-9"]);
    expect(await readPoolRecord(busy.deps.paths)).toEqual(POOL_RECORD);
  });

  it("asks for the token by its variable, and says which servers may be left", async () => {
    const w = await world({ env: {}, ownClient: true });
    expect(await caught(deleteCreatedServersFromHere(w.deps, w.input))).toMatchObject({
      code: "CREDENTIALS_MISSING",
      message: expect.stringContaining("web-9 and job-9"),
      hint: expect.stringContaining("OPSCREW_CONTROLLER_HCLOUD_TOKEN"),
    });
    expect(w.handler.requests).toEqual([]);
  });

  it("refuses while app has the program, before it asks the provider", async () => {
    const w = await world({ app: { stdout: "pool_program:yes\n" } });
    expect(await caught(deleteCreatedServersFromHere(w.deps, w.input))).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("doesn't delete them from this computer"),
    });
    expect(w.pool.lists).toBe(0);
  });
});

describe("runPoolDeletion", () => {
  /** A larger plan's approval of `details`, with deletions allowed. */
  const larger = async (w: Awaited<ReturnType<typeof world>>, details: string) => {
    const bound = { details };
    const hash = sha256Hex(canonicalJson(bound));
    await w.deps.approvals.request({
      kind: "remote-exec",
      title: "Move shop to a new server",
      details,
      planHash: hash,
      allowDestroy: true,
      confirmPhrase: "app",
    });
    return { kind: "remote-exec" as const, hash, bound };
  };

  it("needs an approval of the hash it is given", async () => {
    const w = await world();
    const deletion = await planPoolDeletion(w.deps, w.input);
    await expect(runPoolDeletion(w.deps, w.input, deletion)).rejects.toMatchObject({
      code: "PLAN_NOT_APPROVED",
    });
    expect(w.pool.deleted).toEqual([]);
  });

  it("goes by a larger plan's approval, as retarget's first (105)", async () => {
    const w = await world({ appDeleted: true });
    const deletion = await planPoolDeletion(w.deps, w.input);
    const approved = await larger(w, [...deletion.lines, deletion.hash].join("\n"));
    await runPoolDeletion(w.deps, w.input, deletion, approved);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
  });

  it("deletes nothing under a larger approval that never named this list", async () => {
    const w = await world({ appDeleted: true });
    const deletion = await planPoolDeletion(w.deps, w.input);
    const refused = { code: "PLAN_NOT_APPROVED" };
    // Approved with deletions, but of something else, or of another list of servers.
    for (const details of ["Move shop", `Move shop\n${"d".repeat(64)}`]) {
      const other = await larger(w, details);
      await expect(runPoolDeletion(w.deps, w.input, deletion, other)).rejects.toMatchObject(
        refused,
      );
      // Naming the list only here isn't enough: the approved hash is of the text the user read.
      const claimed = { ...other, bound: { details: `${details}\n${deletion.hash}` } };
      await expect(runPoolDeletion(w.deps, w.input, deletion, claimed)).rejects.toMatchObject(
        refused,
      );
    }
    expect(w.pool.deleted).toEqual([]);
  });

  it("binds the hash to each server, and not to the order of the list", async () => {
    const hash = async (resources: readonly PoolResource[]) => {
      const w = await world({ resources });
      return (await planPoolDeletion(w.deps, w.input)).hash;
    };
    const both = [...createdServer("web-9", 1), ...createdServer("job-9", 11)];
    expect(await hash([...both].reverse())).toBe(await hash(both));
    expect(await hash(createdServer("web-9", 1))).not.toBe(await hash(both));
    expect(await hash(createdServer("web-9", 3))).not.toBe(await hash(createdServer("web-9", 1)));
  });
});

describe.skipIf(!SH_AVAILABLE)("poolQuestion", () => {
  it("finds what is left of a pool, and only a rotation's hold", async () => {
    const root = await tempDir("opscrew-pool-question-");
    const posix = root
      .replaceAll("\\", "/")
      .replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
    const ask = () => {
      const command = poolQuestion("shop").replaceAll(/'\/(srv|etc)\//g, `'${posix}/$1/`);
      const res = spawnSync("sh", ["-c", command], { encoding: "utf8" });
      expect([res.status, res.stderr]).toEqual([0, ""]);
      return res.stdout;
    };
    const app = join(root, "srv/apps/shop");
    const put = async (path: string, text: string) => {
      await mkdir(dirname(join(app, path)), { recursive: true });
      await writeFile(join(app, path), text);
    };
    expect(ask()).toBe("pool_program:no\n");
    for (const path of [".controllers/pool.json", ".controllers/created/app.env"]) {
      await put(path, "x\n");
      expect([path, poolMore(ask())]).toEqual([path, { left: true, rotation: false }]);
      await rm(join(app, ".controllers"), { recursive: true });
    }
    for (const [hold, rotation] of [
      [`rotation ${"a".repeat(64)}\n`, true],
      ["restore\n", false],
      ["promotion 1\n", false],
      ["", false],
    ] as const) {
      await put(".snapshots/.held", hold);
      expect([hold, poolMore(ask())]).toEqual([hold, { left: false, rotation }]);
    }
  });
});

describe("readPoolHost", () => {
  const state = async (app: Partial<CommandResult>) => {
    const { deps, input } = await world({ app });
    return readPoolHost(deps, input);
  };
  const ssh = (stderr: string) => ({ exitCode: 255, stderr });

  it("tells a server that is gone from one that answers", async () => {
    expect(await state({ stdout: "pool_program:yes\n" })).toMatchObject({ state: "program" });
    expect(await state({ stdout: "pool_program:no\n" })).toMatchObject({ state: "no-program" });
    expect(await state(NO_ANSWER)).toMatchObject({ state: "silent" });
    expect(await state({ stdout: "pool_program:no\npool_gone:yes\n" })).toMatchObject({
      state: "no-program",
      emptied: true,
    });
    const changed = "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification";
    expect(await state(ssh(`${changed} failed.`))).toMatchObject({
      state: "silent",
      why: "another server answers at its address",
    });
  });

  it("stops for any other answer: the program may be at work there", async () => {
    const cases: [Partial<CommandResult>, string][] = [
      [ssh("deploy@203.0.113.10: Permission denied (publickey)."), "Permission denied"],
      [ssh("ssh: connect to host 203.0.113.10 port 22: Connection refused"), "refused"],
      [ssh("ssh: connect to host 203.0.113.10 port 22: Network is unreachable"), "unreachable"],
      [ssh("Host key verification failed."), "no host key of it on record"],
      [{ exitCode: 1, timedOut: true }, "took too long"],
      [{ exitCode: 0, stdout: "" }, "not what OpsCrew asked for"],
    ];
    for (const [answer, why] of cases) {
      const error = await caught(state(answer));
      expect(error, why).toMatchObject({ code: "COMMAND_FAILED" });
      expect(error.message).toContain(why);
      expect(error.message).toContain("nothing was deleted");
      // The way out by hand, for an app that is lost all the same.
      expect(error.hint).toContain("delete the servers web-9 and job-9");
      expect(error.hint).toContain("delete .opscrew/pool.json");
      expect(error.hint).not.toContain("scaling.pool");
      expect(`${error.message} ${error.hint}`).not.toContain("..");
    }
  });

  it("says to take the pool out of the plan too, when the plan has it", async () => {
    const { deps, input } = await world({ app: ssh("Permission denied (publickey).") });
    const plan = withCreatedCopies(input.plan, { installed: true });
    const error = await caught(readPoolHost(deps, { ...input, plan }));
    // With the record alone gone, the plan's slots with keys would name the pool again.
    expect(error.hint).toMatch(
      /delete \.opscrew\/pool\.json and take scaling\.pool out of opscrew\/plan\.yaml/,
    );
  });

  it("says what this computer lacks, never that the server is gone", async () => {
    const input = { plan: testPlan(), record: POOL_RECORD };
    const none = await createTestPhaseDeps();
    expect((await caught(readPoolHost(none, input))).message).toContain("the app's deploy key");

    const key = await createTestPhaseDeps();
    await mkdir(dirname(key.paths.files.deployKey), { recursive: true });
    await writeFile(key.paths.files.deployKey, "a placeholder for the deploy key\n");
    expect((await caught(readPoolHost(key, input))).message).toContain("no address of it");
  });

  it("doesn't take a private address, or a server without public access, for silence", async () => {
    const w = await world();
    const vpn = (): RemoteExec => ({
      host: "10.44.0.1",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "", ...NO_ANSWER }),
    });
    expect(
      await caught(readPoolHost(w.deps, { ...w.input, services: { remote: vpn } })),
    ).toMatchObject({
      message: expect.stringContaining("doesn't answer at its private address"),
      hint: expect.stringContaining("(VPN)"),
    });
    const plan = {
      ...w.input.plan,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
    } as DeployPlan;
    const asked = w.app.commands.length;
    expect((await caught(readPoolHost(w.deps, { ...w.input, plan }))).message).toContain(
      "its access isn't public",
    );
    expect(w.app.commands).toHaveLength(asked);
  });

  it("asks nothing of an app OpsCrew deleted", async () => {
    const w = await world({ appDeleted: true });
    expect(await readPoolHost(w.deps, w.input)).toEqual({ state: "deleted" });
    expect(w.app.commands).toEqual([]);
  });
});
