/**
 * Encryption at rest in `opscrew provision` on a server OpsCrew created (feature 081): a
 * `--plan-only` run shows every plan the run that applies asks for, and changes nothing.
 */
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import type { OpsCrewError } from "@opscrew/core";
import { IMAGES, runtimeDir } from "@opscrew/iac-templates";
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
import { ensureDataKey, readDataKey } from "./data-encryption";
import { type DataEncryptionStepInput, dataEncryptionStep } from "./encryption-step";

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
      return [
        ...(state.plain
          ? [`data\tdb\t${PLAIN}\t${INSIDE}\t${state.bytes}`, `holds\t${PLAIN}`]
          : []),
        ...(state.plainSnapshots ? ["snapshots\t2000000", `holds\t${SNAPSHOTS}`] : []),
        "",
      ].join("\n");
    }
    if (/opscrew-host: crypt-move-inventory-out/.test(text)) {
      if (!state.mounted) return "";
      return [
        `data\tdb\t${INSIDE}\t${PLAIN}\t${state.inside ? 40_000_000 : 4096}`,
        ...(state.inside ? [`holds\t${INSIDE}`] : []),
        "snapshots\t4096",
        "",
      ].join("\n");
    }
    if (text.includes("data-crypt.inspect")) {
      const yes = (value: boolean) => (value ? "yes" : "no");
      return `backing=file\nbackingPresent=${yes(state.present)}\nmounted=${yes(state.mounted)}\n`;
    }
    if (text.includes("printf 'present")) return state.present ? "present\n" : "absent\n";
    if (text.includes("opscrew-host: data-crypt.apply")) {
      state.present = true;
      state.mounted = true;
      return "ok\n";
    }
    if (/opscrew-host: crypt-move-in\b/.test(text)) {
      Object.assign(state, { plain: false, plainSnapshots: false, inside: true });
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
  const moves = () => ran.filter((text) => /opscrew-host: crypt-move-in\b/.test(text));
  /** Nothing was approved, stored or changed. */
  const expectOnlyRead = () => {
    expect(handler.requests).toEqual([]);
    expect(applied()).toEqual([]);
    expect(moves()).toEqual([]);
    expect(github.secrets.size).toBe(0);
    expect([...github.environments.values()].flatMap((secrets) => [...secrets])).toEqual([]);
  };
  return { deps, handler, answers, state, ran, input, local, applied, moves, expectOnlyRead };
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
  });

  it("changes nothing when both places hold data, and says how to go on with either", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, plain: true });
    for (const planOnly of [true, false]) {
      const stopped = await dataEncryptionStep(s.deps, { ...s.input, planOnly }).then(
        () => undefined,
        (error: unknown) => error as OpsCrewError,
      );
      expect(stopped?.code).toBe("PHASE_PRECONDITION");
      expect(stopped?.message).toContain(`${PLAIN} (about 47.7 MB)`);
      expect(stopped?.message).toContain(`${INSIDE} (about 38.1 MB)`);
      // The older data goes back into the app with the encrypted copy kept.
      expect(stopped?.hint).toContain("mv /e/data /e/before-move/");
      expect(stopped?.hint).toContain("`opscrew provision`");
      // Or the encrypted copy stays the app's.
      expect(stopped?.hint).toContain("-rf /d/db");
      s.expectOnlyRead();
    }
  });

  it("looks inside a locked volume once it is open, before any move", async () => {
    const s = await server(encrypted, { ...ENCRYPTED, plain: true, mounted: false });
    const later: string[] = [];
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true, later });
    expect(shown.move).toBeUndefined();
    expect(later.join("\n")).toMatch(/locked/);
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
    const later: string[] = [];
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true, later });
    expect(shown).toMatchObject({ hostPlans: [], applied: false });
    expect(later).toEqual([expect.stringMatching(/encryption at rest.*once the server/)]);
    s.expectOnlyRead();

    // A plan without encryption has nothing to say.
    const none: string[] = [];
    const p = await server(plain, {}, { noServer: true });
    await dataEncryptionStep(p.deps, { ...p.input, planOnly: true, later: none });
    expect(none).toEqual([]);
  });
});
