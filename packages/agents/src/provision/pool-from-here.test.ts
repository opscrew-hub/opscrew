// Feature 100, T10021 (ADR 0042, amendment of 2026-12-23, point 16): deleting the servers on demand
// from this computer.
import type { CommandResult, PoolResource } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { readPoolFile, readPoolRecord, writePoolRecord } from "../shared/pool-record";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  createdServer,
  FakeServerPool,
  NO_ANSWER,
  POOL_RECORD,
  recordedApp,
} from "../testing/created-servers";
import {
  deleteCreatedServersFromHere,
  type PoolFromHereInput,
  planPoolDeletion,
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
    services: {
      remote: app.remote,
      sleep: async (ms) => {
        slept.push(ms);
      },
      ...(options.ownClient === true ? {} : { serverPool: pool }),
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

describe("deleteCreatedServersFromHere", () => {
  it("deletes what the approval named, then forgets the pool", async () => {
    const w = await world();
    const approval = await deleteCreatedServersFromHere(w.deps, w.input);
    expect(approval?.approved).toBe(true);
    expect(w.pool.deleted.sort()).toEqual(["job-9", "web-9"]);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");

    const [request] = w.handler.requests;
    expect(request).toMatchObject({
      kind: "iac-apply",
      allowDestroy: true,
      confirmPhrase: "shop-prod",
      planHash: approval?.planHash,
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

  it("deletes nothing when it isn't approved, and keeps the record", async () => {
    const w = await world({ approve: false });
    expect(await caught(deleteCreatedServersFromHere(w.deps, w.input))).toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("they go on costing money"),
      hint: expect.stringMatching(/opscrew provision --approve [0-9a-f]{64} --confirm shop-prod/),
    });
    expect(w.pool.deleted).toEqual([]);
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
  });

  it("asks for nothing when the provider has nothing of the pool", async () => {
    const w = await world({ resources: [] });
    expect(await deleteCreatedServersFromHere(w.deps, w.input)).toBeUndefined();
    expect(w.handler.requests).toEqual([]);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
  });

  it("names what stays, what it costs and the command that goes on", async () => {
    const w = await world({ resources: createdServer("web-9", 1) });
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
  it("needs an approval of the hash it is given", async () => {
    const w = await world();
    const deletion = await planPoolDeletion(w.deps, w.input);
    if (deletion === undefined) throw new Error("nothing to delete");
    await expect(runPoolDeletion(w.deps, w.input, deletion)).rejects.toMatchObject({
      code: "PLAN_NOT_APPROVED",
    });
    expect(w.pool.deleted).toEqual([]);
  });

  it("goes by a larger plan's approval, as retarget's first (105)", async () => {
    const w = await world();
    const deletion = await planPoolDeletion(w.deps, w.input);
    if (deletion === undefined) throw new Error("nothing to delete");
    const planHash = "e".repeat(64);
    await w.deps.approvals.request({
      kind: "iac-apply",
      title: "Move shop to a new server",
      details: [...deletion.lines, deletion.hash].join("\n"),
      planHash,
      allowDestroy: true,
      confirmPhrase: deletion.confirmPhrase,
    });
    await runPoolDeletion(w.deps, w.input, deletion, planHash);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
  });

  it("binds the hash to each server, and not to the order of the list", async () => {
    const hash = async (resources: readonly PoolResource[]) => {
      const w = await world({ resources });
      return (await planPoolDeletion(w.deps, w.input))?.hash;
    };
    const both = [...createdServer("web-9", 1), ...createdServer("job-9", 11)];
    expect(await hash([...both].reverse())).toBe(await hash(both));
    expect(await hash(createdServer("web-9", 1))).not.toBe(await hash(both));
    expect(await hash(createdServer("web-9", 3))).not.toBe(await hash(createdServer("web-9", 1)));
  });
});

describe("readPoolHost", () => {
  const state = async (app: Partial<CommandResult>) => {
    const { deps, input } = await world({ app });
    return readPoolHost(deps, input.plan, input.services);
  };
  const ssh = (stderr: string) => ({ exitCode: 255, stderr });

  it("tells a server that is gone from one that answers", async () => {
    expect(await state({ stdout: "pool_program:yes\n" })).toMatchObject({ state: "program" });
    expect(await state({ stdout: "pool_program:no\n" })).toMatchObject({ state: "no-program" });
    expect(await state(NO_ANSWER)).toMatchObject({ state: "silent" });
    expect(await state(ssh("Host key verification failed."))).toMatchObject({
      state: "silent",
      why: "another server answers at its address",
    });
  });

  it("stops for any other answer: the program may be at work there", async () => {
    for (const answer of [
      ssh("deploy@203.0.113.10: Permission denied (publickey)."),
      ssh("ssh: connect to host 203.0.113.10 port 22: Connection refused"),
      { exitCode: 0, stdout: "" },
    ]) {
      await expect(state(answer)).rejects.toMatchObject({
        code: "COMMAND_FAILED",
        message: expect.stringContaining("nothing was deleted"),
      });
    }
  });

  it("counts a server this computer has no address of as gone", async () => {
    const deps = await createTestPhaseDeps();
    expect(await readPoolHost(deps, testPlan())).toMatchObject({ state: "silent" });
  });
});
