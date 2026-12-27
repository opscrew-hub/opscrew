/**
 * Encryption at rest in `opscrew provision` on a server OpsCrew created (feature 081): a
 * `--plan-only` run shows every plan the run that applies asks for, and changes nothing.
 */
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import type { OpsCrewError } from "@opscrew/core";
import { IMAGES, runtimeDir, snapshotScript } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createTestPhaseDeps,
  FakeGitHub,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import {
  DATA_KEY_SECRET_NAME,
  ensureDataKey,
  ensureUnlockKey,
  keepsUnlockKey,
  readDataKey,
  UNLOCK_SSH_KEY_SECRET_NAME,
} from "./data-encryption";
import { type DataEncryptionStepInput, dataEncryptionStep } from "./encryption-step";
import { laterTexts } from "./more-plans";
import type { LaterPlan } from "./types";

const APPLY = /opscrew-host: \S*apply/;

const PLAIN = "/srv/data/shop/db";
const INSIDE = "/srv/crypt/shop/data/db";
const SNAPSHOTS = "/srv/apps/shop/.snapshots";

/** What the server holds. A script the step applies changes it, as on a real server. */
interface ServerState {
  /** The container is there. */
  present: boolean;
  /** The container is open. */
  mounted: boolean;
  /** Unencrypted data is on the server's disk. */
  plain: boolean;
  /** The app's snapshots are in a real folder on the server's disk. */
  plainSnapshots: boolean;
  /** The encrypted volume holds data; its empty folders are there whenever it is open. */
  inside: boolean;
  /** The size of the unencrypted data. */
  bytes: number;
  /** An interrupted move: what the server says of it, on top of the lines above. */
  marker?: string;
  /** What the inventory of the server's disk and of the volume says instead of all that. */
  inventory?: { in?: string; out?: string };
  /** The container's config is gone, as when the end of a move out was interrupted. */
  noConfig?: boolean;
}

const NEW_SERVER: ServerState = {
  present: false,
  mounted: false,
  plain: true,
  plainSnapshots: false,
  inside: false,
  bytes: 50_000_000,
};
const ENCRYPTED: ServerState = {
  ...NEW_SERVER,
  present: true,
  mounted: true,
  plain: false,
  inside: true,
};

async function server(
  plan: DeployPlan,
  initial: Partial<ServerState> = {},
  options: {
    /** Answers each approval; yes to all unless said. */
    answer?: (request: ApprovalRequest) => boolean;
    /** This computer has no data key. It has one wherever the container is there, unless said. */
    noKey?: boolean;
    /** The server isn't created yet. */
    noServer?: boolean;
  } = {},
) {
  const state: ServerState = { ...NEW_SERVER, ...initial };
  const answers = { now: options.answer ?? (() => true) };
  const handler = new ScriptedApprovalHandler((request) => answers.now(request));
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  await ensureDeployKey(deps.paths, deps.redactor);
  if (options.noServer !== true) await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  if (state.present && options.noKey !== true) await ensureDataKey(deps);
  const ran: string[] = [];
  const answer = (text: string): string => {
    if (/opscrew-host: privilege\b/.test(text)) return "docker\n";
    if (text.includes("opscrew-host: record.read")) return "";
    if (/opscrew-host: crypt-move-inventory-in/.test(text)) {
      if (state.inventory?.in !== undefined) return state.inventory.in;
      return [
        ...(state.plain
          ? [`data\tdb\t${PLAIN}\t${INSIDE}\t${state.bytes}`, `holds\t${PLAIN}`]
          : []),
        ...(state.plainSnapshots ? ["snapshots\t2000000", `holds\t${SNAPSHOTS}`] : []),
        `newest\t${PLAIN}\t1765600000`,
        ...(state.marker === undefined ? [] : [`marker\t${state.marker}`]),
        "",
      ].join("\n");
    }
    if (/opscrew-host: crypt-move-inventory-out/.test(text)) {
      if (state.inventory?.out !== undefined) return state.inventory.out;
      if (!state.mounted) return "locked\n";
      return [
        `data\tdb\t${INSIDE}\t${PLAIN}\t${state.inside ? 40_000_000 : 4096}`,
        ...(state.inside ? [`holds\t${INSIDE}`] : []),
        `newest\t${INSIDE}\t1765700000`,
        ...(state.marker === undefined ? [] : [`marker\t${state.marker}`]),
        "snapshots\t4096",
        "",
      ].join("\n");
    }
    if (text.includes("data-crypt.inspect")) {
      const yes = (value: boolean) => (value ? "yes" : "no");
      return `backing=${state.noConfig === true ? "" : "file"}\nbackingPresent=${yes(state.present)}\nmounted=${yes(state.mounted)}\n`;
    }
    if (text.includes("printf 'present")) return state.present ? "present\n" : "absent\n";
    if (text.includes("opscrew-host: data-crypt.apply")) {
      state.present = true;
      state.mounted = true;
      return "ok\n";
    }
    if (/opscrew-host: crypt-move-in\b(?!-)/.test(text)) {
      Object.assign(state, { plain: false, plainSnapshots: false, inside: true });
      state.marker = undefined;
      state.inventory = undefined;
      return "ok\n";
    }
    if (/opscrew-host: crypt-move-out\b(?!-)/.test(text)) {
      Object.assign(state, { present: false, mounted: false, plain: true, inside: false });
      return "ok\n";
    }
    return state.mounted ? "state=in-place\n" : "ok\n";
  };
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command, runOptions) => {
      const text = `${command}\n${runOptions?.input ?? ""}`;
      ran.push(text);
      return { exitCode: 0, stdout: answer(text), stderr: "" };
    },
  });
  const github = new FakeGitHub();
  const input: DataEncryptionStepInput = {
    plan,
    services: { remote },
    hadDeployment: true,
    files: [
      {
        path: `${runtimeDir(plan)}/compose.yaml`,
        content:
          "services:\n  db:\n    image: postgres:17\n    volumes:\n      - /srv/data/shop/db:/var/lib/postgresql/data\n",
      },
    ],
    outputs: async () => ({}),
    repository: "acme/shop",
    github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
    command: "opscrew provision",
    phase: "provision",
  };
  const { github: _github, ...local } = input;
  const applied = () => ran.filter((text) => APPLY.test(text));
  const moves = () => ran.filter((text) => /opscrew-host: crypt-move-(?:in|out)\b(?!-)/.test(text));
  /** Nothing was approved, stored or changed. */
  const expectOnlyRead = () => {
    expect(handler.requests).toEqual([]);
    expect(applied()).toEqual([]);
    expect(moves()).toEqual([]);
    expect(github.secrets.size).toBe(0);
    expect([...github.environments.values()].flatMap((secrets) => [...secrets])).toEqual([]);
  };
  return {
    deps,
    handler,
    answers,
    state,
    ran,
    github,
    input,
    local,
    applied,
    moves,
    expectOnlyRead,
  };
}

const isMove = (request: ApprovalRequest) => request.confirmPhrase === "shop-encrypt";

const plain = testPlan({ postgres: true, deployed: true });
const encrypted = DeployPlanSchema.parse({
  ...plain,
  dataEncryption: { backing: "file", sizeGb: 20 },
});

describe("encryption at rest in a plan-only run (#536)", () => {
  it("shows the container's, the unlock key's and the move's plans when it is turned on", async () => {
    const s = await server(encrypted);
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.hostPlans.map(({ plan }) => plan.steps.map(({ state }) => state))).toEqual([
      ["change"],
      ["change"],
    ]);
    expect(shown.move).toMatchObject({ applied: false, plan: { direction: "in" } });
    expect(shown.applied).toBe(false);
    s.expectOnlyRead();
    // The hashes are stable, so the run that applies asks for the same ones.
    const again = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(again.hostPlans.map(({ hash }) => hash)).toEqual(
      shown.hostPlans.map(({ hash }) => hash),
    );
    expect(again.move?.planHash).toBe(shown.move?.planHash);
  });

  it("shows the plan that moves the data out when it is turned off, and nothing where it never was", async () => {
    const off = await server(plain, ENCRYPTED);
    const shown = await dataEncryptionStep(off.deps, { ...off.input, planOnly: true });
    expect(shown.move).toMatchObject({ applied: false, plan: { direction: "out" } });
    expect(shown.hostPlans).toHaveLength(1);
    off.expectOnlyRead();

    const never = await server(plain);
    const nothing = await dataEncryptionStep(never.deps, { ...never.input, planOnly: true });
    expect(nothing).toMatchObject({ hostPlans: [], applied: false });
    expect(nothing.move).toBeUndefined();
    never.expectOnlyRead();
  });

  it("asks for no approval of what is in place", async () => {
    const s = await server(encrypted, ENCRYPTED);
    const shown = await dataEncryptionStep(s.deps, { ...s.local, planOnly: true });
    expect(shown.hostPlans.flatMap(({ plan }) => plan.steps.map(({ state }) => state))).toEqual([
      "in-place",
      "in-place",
    ]);
    expect(shown.move).toBeUndefined();
    s.expectOnlyRead();
  });

  it("applies on a server OpsCrew created as root through the pinned image", async () => {
    const s = await server(encrypted, { plain: false });
    const applied = await dataEncryptionStep(s.deps, { ...s.local, hadDeployment: false });
    expect(applied.applied).toBe(true);
    expect(s.handler.requests.map(({ kind }) => kind)).toEqual(["host-apply", "host-apply"]);
    const scripts = s.applied();
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.some((text) => text.includes(IMAGES.caddy.ref))).toBe(true);
  });
});

describe("unencrypted data that hasn't been moved (#536)", () => {
  it("offers the move again after it was refused, until it is done", async () => {
    const s = await server(encrypted, {}, { answer: (request) => !isMove(request) });
    await expect(dataEncryptionStep(s.deps, s.local)).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringContaining("--confirm shop-encrypt"),
    });
    expect(s.state).toMatchObject({ mounted: true, plain: true, inside: false });

    // Refused again: the run stops there each time, so it never reaches the pull request.
    await expect(dataEncryptionStep(s.deps, s.local)).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(s.moves()).toEqual([]);

    s.answers.now = () => true;
    const done = await dataEncryptionStep(s.deps, s.local);
    expect(done.move).toMatchObject({ applied: true, plan: { direction: "in" } });
    expect(s.moves()).toHaveLength(1);

    const after = await dataEncryptionStep(s.deps, s.local);
    expect(after.move).toBeUndefined();
  });

  it("offers the move whatever the record of a deployment says", async () => {
    const s = await server(encrypted, { present: true, mounted: true });
    const shown = await dataEncryptionStep(s.deps, {
      ...s.input,
      hadDeployment: false,
      planOnly: true,
    });
    expect(shown.move).toMatchObject({ applied: false, plan: { direction: "in" } });
    s.expectOnlyRead();
  });

  it("asks for the hash --plan-only showed when the app wrote more data since", async () => {
    const s = await server(encrypted);
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.move?.plan.summary).toContain("about 47.7 MB");
    s.state.bytes += 9_000_000;
    await dataEncryptionStep(s.deps, s.local);
    expect(s.handler.requests.find(isMove)?.planHash).toBe(shown.move?.planHash);
    // What has to come next is said before it is approved.
    expect(s.handler.requests.find(isMove)?.details).toContain("Merge the pull request");
  });

  it("changes nothing when both places hold data, and says how to go on with either", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, plain: true });
    for (const planOnly of [true, false]) {
      const stopped = await dataEncryptionStep(s.deps, { ...s.input, planOnly }).then(
        () => undefined,
        (error: unknown) => error as OpsCrewError,
      );
      expect(stopped?.code).toBe("PHASE_PRECONDITION");
      expect(stopped?.message).toContain(`${PLAIN} (about 47.7 MB`);
      expect(stopped?.message).toContain(`${INSIDE} (about 38.1 MB`);
      // The older data goes back into the app with the encrypted copy kept.
      expect(stopped?.hint).toContain("mv /e/data $d/");
      expect(stopped?.hint).toContain("mkdir $d");
      // Never a folder that is there already.
      expect(stopped?.hint).toContain("d=/e/before-move-$(date +%s)");
      // Which one is newer.
      expect(stopped?.message).toContain("last written 2025-12-13 04:26 UTC");
      expect(stopped?.message).toContain("last written 2025-12-14 08:13 UTC");
      expect(stopped?.hint).toContain("`opscrew provision`");
      // Or the encrypted copy stays the app's.
      expect(stopped?.hint).toContain("-rf /d/db");
      s.expectOnlyRead();
    }
  });

  it("looks inside a locked volume once it is open, before any move", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, plain: true, mounted: false });
    const later: LaterPlan[] = [];
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true, later });
    expect(shown.move).toBeUndefined();
    expect(laterTexts(later).join("\n")).toMatch(/locked/);
    s.expectOnlyRead();

    await expect(dataEncryptionStep(s.deps, s.local)).rejects.toMatchObject({
      message: expect.stringContaining(INSIDE),
    });
    expect(s.state.mounted).toBe(true);
    expect(s.handler.requests.some(isMove)).toBe(false);
    expect(s.moves()).toEqual([]);
  });

  it("moves snapshots left on the server's disk beside an encrypted app", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, plainSnapshots: true });
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.move?.plan.summary).toContain("snapshots");
    s.expectOnlyRead();
  });
});

describe("OpsCrew's own files that change with the data (#536)", () => {
  /** The lines the move reads on standard input, decoded. */
  const files = (text: string | undefined) =>
    (/([\w+/=]{40,})\n([\w+/=]{40,})\n/.exec(text ?? "") ?? [])
      .slice(1)
      .map((line) => Buffer.from(line, "base64").toString("utf8"));

  it("installs the plan's own snapshot.sh, in either direction", async () => {
    const on = await server(encrypted);
    await dataEncryptionStep(on.deps, on.local);
    expect(files(on.moves()[0])).toEqual([
      on.input.files[0]?.content,
      `${snapshotScript(encrypted).join("\n")}\n`,
    ]);
    expect(snapshotScript(encrypted).join("\n")).toContain("held encryption ");

    const off = await server(plain, ENCRYPTED);
    await dataEncryptionStep(off.deps, off.local);
    expect(files(off.moves()[0])[1]).toBe(`${snapshotScript(plain).join("\n")}\n`);
  });

  it("changes nothing for an app that is still behind the server's shared proxy", async () => {
    const inventory = `data\tdb\t${PLAIN}\t${INSIDE}\t5000\nholds\t${PLAIN}\nshared-proxy\n`;
    const own = (content: string) => `${content}  app-proxy:\n    image: proxy\n`;
    for (const planOnly of [true, false]) {
      const s = await server(encrypted, { inventory: { in: inventory } });
      const withProxy = s.input.files.map((file) => ({ ...file, content: own(file.content) }));
      const error = await dataEncryptionStep(s.deps, {
        ...s.local,
        planOnly,
        files: withProxy,
      }).then(
        () => undefined,
        (thrown: OpsCrewError) => thrown,
      );
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(error?.message).toContain("Nothing was changed on the server");
      expect(error?.hint).toContain("opscrew design --no-encrypt-data");
      expect(error?.hint).toContain("opscrew provision");
      s.expectOnlyRead();
    }
    // An app without a proxy of its own in the new version either has nothing to wait for.
    const without = await server(encrypted, { inventory: { in: inventory } });
    const shown = await dataEncryptionStep(without.deps, { ...without.input, planOnly: true });
    expect(shown.move).toMatchObject({ applied: false });
  });
});

describe("a move that was interrupted (#536)", () => {
  it("is offered again although the server's disk holds no data of the app any more", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, marker: "in\tswitched" });
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.move).toMatchObject({ applied: false, plan: { direction: "in" } });
    await dataEncryptionStep(s.deps, s.local);
    expect(s.moves()).toHaveLength(1);
    expect((await dataEncryptionStep(s.deps, s.local)).move).toBeUndefined();
  });

  it("reads the disk again once a locked volume is open, and says that it goes on", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, mounted: false, marker: "in\tswitching" });
    const done = await dataEncryptionStep(s.deps, s.local);
    expect(done.move).toMatchObject({ applied: true, plan: { direction: "in" } });
    const reads = s.ran.filter((text) => /opscrew-host: crypt-move-inventory-in/.test(text));
    expect(reads).toHaveLength(2);
    expect(s.handler.requests.find(isMove)?.details).toContain("An earlier move was interrupted");
  });

  it("says in the plan which older copy it only removes", async () => {
    const s = await server(encrypted, {
      ...ENCRYPTED,
      inventory: {
        in: `data\tdb\t${PLAIN}\t${INSIDE}\t50000000\nstale\t${PLAIN}\told\nfinish\t${PLAIN}\nmarker\tin\tswitched\n`,
      },
    });
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.move?.plan.items).toEqual([expect.objectContaining({ name: "db", finish: true })]);
    expect(shown.move?.plan.summary).toMatch(/data db: .*removed/);
  });

  it("never takes half a copy for the app's data", async () => {
    const s = await server(encrypted, {
      ...ENCRYPTED,
      inventory: {
        in: `data\tdb\t${PLAIN}\t${INSIDE}\t4096\nmarker\tin\tcopying\n`,
        out: `data\tdb\t${INSIDE}\t${PLAIN}\t4096\nstale\t${INSIDE}\tpartial\nmarker\tin\tcopying\n`,
      },
      marker: "in\tcopying",
    });
    for (const plan of [encrypted, plain]) {
      await expect(dataEncryptionStep(s.deps, { ...s.local, plan })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("incomplete"),
        hint: expect.stringContaining("snapshot"),
      });
    }
    expect(s.moves()).toEqual([]);
  });
});

describe("turning encryption off (#536)", () => {
  it("changes nothing when both places hold data, and says how to go on with either", async () => {
    const s = await server(plain, { ...ENCRYPTED, plain: true });
    for (const planOnly of [true, false]) {
      const stopped = await dataEncryptionStep(s.deps, { ...s.input, planOnly }).then(
        () => undefined,
        (error: unknown) => error as OpsCrewError,
      );
      expect(stopped?.code).toBe("PHASE_PRECONDITION");
      expect(stopped?.message).toContain(`${PLAIN} (about 47.7 MB`);
      expect(stopped?.message).toContain(`${INSIDE} (about 38.1 MB`);
      // Either copy can be set aside; the volume's own goes with the volume.
      expect(stopped?.hint).toContain("shop.before-move-$(date +%s)");
      expect(stopped?.hint).toContain("mv /e/data $d/");
      expect(stopped?.hint).toContain("deletes the encrypted volume");
      s.expectOnlyRead();
    }
  });

  it("asks to unlock a locked volume first, and says so in a plan-only run", async () => {
    const s = await server(plain, { ...ENCRYPTED, mounted: false });
    const later: LaterPlan[] = [];
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true, later });
    expect(shown.move).toBeUndefined();
    expect(laterTexts(later).join("\n")).toContain("opscrew unlock");
    await expect(dataEncryptionStep(s.deps, s.local)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("opscrew unlock"),
    });
    s.expectOnlyRead();
  });

  it("stops when the server doesn't answer, unless the infrastructure plan comes first", async () => {
    const s = await server(plain, ENCRYPTED);
    const services = {
      remote: (host: string): RemoteExec => ({
        host,
        run: async () => ({ exitCode: 255, stdout: "", stderr: "" }),
      }),
    };
    const input = { ...s.local, services };
    await expect(dataEncryptionStep(s.deps, input)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect(
      await dataEncryptionStep(s.deps, { ...input, beforeInfrastructure: true }),
    ).toMatchObject({ applied: false, hostPlans: [] });
  });

  it("finishes one that stopped while the volume was taken down, with nothing left to open", async () => {
    const s = await server(plain, {
      ...ENCRYPTED,
      mounted: false,
      plain: true,
      noConfig: true,
      inventory: {
        out: `data\tdb\t${INSIDE}\t${PLAIN}\t0\nstale\t${INSIDE}\told\nfinish\t${INSIDE}\nmarker\tout\tswitched\n`,
      },
    });
    const done = await dataEncryptionStep(s.deps, s.local);
    expect(done.move).toMatchObject({ applied: true, plan: { direction: "out", backing: "file" } });
    expect(s.moves()).toHaveLength(1);
    // The probe looks for what such a move leaves last.
    expect(s.ran.some((text) => text.includes("/srv/apps/shop/.crypt-move"))).toBe(true);
  });
});

describe("what could still open a volume that is gone (#536)", () => {
  /** A server without a container, and a computer that still keeps the unlock key. */
  async function left(over: Parameters<typeof server>[1] = {}) {
    const s = await server(plain, over);
    await ensureUnlockKey(s.deps);
    const secrets = new Map([
      [DATA_KEY_SECRET_NAME, "key"],
      [UNLOCK_SSH_KEY_SECRET_NAME, "key"],
    ]);
    s.github.environments.set("production", secrets);
    return { ...s, secrets };
  }

  it("is taken away in the next run, and then never asked about again", async () => {
    const s = await left();
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.hostPlans).toHaveLength(1);
    expect(await keepsUnlockKey(s.deps)).toBe(true);
    expect(s.secrets.size).toBe(2);

    await dataEncryptionStep(s.deps, s.input);
    expect(s.secrets.size).toBe(0);
    expect(await keepsUnlockKey(s.deps)).toBe(false);

    s.ran.length = 0;
    expect((await dataEncryptionStep(s.deps, s.input)).hostPlans).toEqual([]);
    expect(s.ran).toHaveLength(1);
  });

  it("stays on the list while GitHub doesn't delete the secrets, and stops no run", async () => {
    const s = await left(ENCRYPTED);
    const github = s.input.github;
    if (github === undefined) throw new Error("no GitHub");
    const failing = Object.assign(Object.create(s.github) as FakeGitHub, {
      deleteEnvironmentSecret: async () => {
        throw new Error("GitHub answered 503.");
      },
    });
    const input = { ...s.input, github: { ...github, api: failing } };
    expect((await dataEncryptionStep(s.deps, input)).move?.applied).toBe(true);
    expect(await keepsUnlockKey(s.deps)).toBe(true);
    // The container is gone by now, and the next run still tries.
    expect(s.state.present).toBe(false);
    await dataEncryptionStep(s.deps, input);
    expect(await keepsUnlockKey(s.deps)).toBe(true);
    await dataEncryptionStep(s.deps, s.input);
    expect(s.secrets.size).toBe(0);
    expect(await keepsUnlockKey(s.deps)).toBe(false);
  });

  it("keeps everything while the server can't say that no container is left", async () => {
    const s = await left();
    const services = {
      remote: (host: string): RemoteExec => ({
        host,
        run: async () => ({ exitCode: 255, stdout: "", stderr: "" }),
      }),
    };
    await dataEncryptionStep(s.deps, { ...s.input, services, beforeInfrastructure: true });
    expect(await keepsUnlockKey(s.deps)).toBe(true);
    expect(s.secrets.size).toBe(2);
  });
});

describe("a database rebuilt into a folder of its own (#536)", () => {
  it("stops before anything is read or changed on the server", async () => {
    const rebuilt = {
      ...encrypted,
      deployment: { ...encrypted.deployment, postgresDataGenerations: { db: "0123456789abcdef" } },
    } as DeployPlan;
    const s = await server(rebuilt);
    for (const planOnly of [true, false]) {
      await expect(dataEncryptionStep(s.deps, { ...s.input, planOnly })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining('"db"'),
      });
    }
    s.expectOnlyRead();
  });

  it("stops at data the inventory can't read instead of leaving it out", async () => {
    const s = await server(encrypted, {
      inventory: { in: `data\t${"x".repeat(65)}\t/srv/data/shop/x\t/srv/crypt/shop/data/x\t1\n` },
    });
    await expect(dataEncryptionStep(s.deps, s.local)).rejects.toMatchObject({
      message: expect.stringContaining("/srv/data/shop/x"),
    });
    s.expectOnlyRead();
  });
});

describe("the data key (#536)", () => {
  it("stops before it makes a key when the container is there and this computer has none", async () => {
    for (const locked of [true, false]) {
      const s = await server(encrypted, { ...ENCRYPTED, mounted: !locked }, { noKey: true });
      await expect(dataEncryptionStep(s.deps, s.input)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining("opscrew secrets restore"),
      });
      expect(await readDataKey(s.deps)).toBeUndefined();
      s.expectOnlyRead();
    }
  });
});

describe("encryption at rest before the server exists (#536)", () => {
  it("says that its plans follow", async () => {
    const s = await server(encrypted, {}, { noServer: true });
    const later: LaterPlan[] = [];
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true, later });
    expect(shown).toMatchObject({ hostPlans: [], applied: false });
    expect(laterTexts(later)).toEqual([
      expect.stringMatching(/encryption at rest.*once the server/),
    ]);
    s.expectOnlyRead();

    // A plan without encryption has nothing to say.
    const none: LaterPlan[] = [];
    const p = await server(plain, {}, { noServer: true });
    await dataEncryptionStep(p.deps, { ...p.input, planOnly: true, later: none });
    expect(none).toEqual([]);
  });
});
