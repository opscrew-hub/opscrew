import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ApplyOptions,
  type HostPlan,
  hostPlanHash,
  type LinuxGsmFacts,
  type SteamLogin,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { dotenvxFile, dotenvxValue, fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDns } from "../dns/run";
import { linuxGsmDifferences } from "../drift/linuxgsm";
import { applyCloudLinuxGsm } from "../provision/linuxgsm";
import { runProvision } from "../provision/run";
import { fileMode, isCopyPath, readLocalFiles, registerGeneratedValues } from "../secrets/files";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { runSteamGuard } from "./guard";
import {
  changeSteamLogin,
  checkSteamLoginChange,
  readSteamLogin,
  requireSteamLogin,
  steamLoginDesignLine,
  steamLoginFile,
  steamLoginRows,
} from "./login";

const USER = "opscrew_games";
const PASSWORD = fakeSecret("generic-password", "game-steam");
const CODE = "AB12C";
const login = { OPSCREW_GAME_STEAM_USER: USER, OPSCREW_GAME_STEAM_PASSWORD: PASSWORD };

function gamePlan(serverScript = "arma3server"): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript } },
  });
}

async function setup(
  options: { plan?: DeployPlan; stored?: object; interactive?: boolean; env?: object } = {},
) {
  const plan = options.plan ?? gamePlan();
  const { root } = await createProject(plan);
  const approvals: ApprovalRequest[] = [];
  const deps = await createTestPhaseDeps({
    root,
    interactive: options.interactive ?? false,
    ...(options.env === undefined ? {} : { env: options.env as Record<string, string> }),
    approvalHandler: new ScriptedApprovalHandler((request) => {
      approvals.push(request);
      return true;
    }),
  });
  if (options.stored !== undefined) {
    const file = steamLoginFile(deps);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(options.stored));
  }
  await ensureDeployKey(deps.paths, deps.redactor);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  return { plan, deps, approvals };
}

const errorOf = async (work: Promise<unknown>): Promise<OpsCrewError> => {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`Expected a refusal, got ${String(error)}`);
  return error;
};
const said = (error: OpsCrewError) => `${error.message}\n${error.hint ?? ""}`;

const remote = (host: string) => ({
  host,
  run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
});

const absent: LinuxGsmFacts = {
  userPresent: false,
  homePresent: false,
  tmuxDirPresent: false,
  serverScriptPresent: false,
  unitActive: false,
};

/** Runs the game's host plan as `provision` does, against a server with `current`. */
async function install(
  s: Awaited<ReturnType<typeof setup>>,
  current: LinuxGsmFacts = absent,
  extra: { planOnly?: boolean; removing?: boolean; plan?: DeployPlan } = {},
) {
  const looked: (SteamLogin | undefined)[] = [];
  const applied: { plan: HostPlan; secrets: ApplyOptions["secrets"] }[] = [];
  const outcome = await applyCloudLinuxGsm(s.deps, {
    plan: extra.plan ?? s.plan,
    services: { remote },
    phase: "provision",
    command: "opscrew provision",
    ...(extra.planOnly ? { planOnly: true } : {}),
    ...(extra.removing ? { removing: true } : {}),
    host: {
      inspect: async (_remote, _app, _script, _ports, value) => {
        looked.push(value);
        return current;
      },
      apply: async (_remote, plan, options) => {
        applied.push({ plan, secrets: options.secrets });
        return { planHash: hostPlanHash(plan), applied: ["linuxgsm"], skipped: [], results: [] };
      },
    },
  });
  return { outcome, looked, applied };
}

/** Everything a run shows or records. */
const everything = (s: Awaited<ReturnType<typeof setup>>) =>
  [s.deps.reporter.text(), JSON.stringify(s.deps.audit.entries), JSON.stringify(s.approvals)].join(
    "\n",
  );

describe("the Steam login a native game needs (#636)", () => {
  it.each([
    [{}, ["OPSCREW_GAME_STEAM_USER", "OPSCREW_GAME_STEAM_PASSWORD"]],
    [{ OPSCREW_GAME_STEAM_USER: USER }, ["OPSCREW_GAME_STEAM_PASSWORD"]],
    [{ OPSCREW_GAME_STEAM_PASSWORD: PASSWORD }, ["OPSCREW_GAME_STEAM_USER"]],
  ])("provision refuses before any plan while a value is missing", async (stored, missing) => {
    const s = await setup({ stored });
    const error = await errorOf(runProvision(s.deps, {}));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain("OPSCREW_GAME_STEAM_USER and OPSCREW_GAME_STEAM_PASSWORD");
    expect(error.message).toContain("Nothing was changed.");
    for (const name of missing) expect(error.hint).toContain(`opscrew values set ${name}`);
    expect(said(error)).not.toContain(PASSWORD);
    expect(s.approvals).toEqual([]);
  });

  it("cancelling a PostgreSQL upgrade goes on to the server without a login", async () => {
    const s = await setup();
    const postgresRebuildRemote = async () => {
      throw new Error("asked the server");
    };
    await expect(
      runProvision(s.deps, { cancelPostgresRebuild: true, services: { postgresRebuildRemote } }),
    ).rejects.toThrow("asked the server");
  });

  it("dns refuses before any approval too, and leaves the plan as it was", async () => {
    const s = await setup({ stored: { OPSCREW_GAME_STEAM_USER: USER } });
    const before = await readFile(s.deps.paths.files.plan, "utf8");
    const error = await errorOf(runDns(s.deps, { domain: "play.example.com" }));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain("Nothing was changed.");
    expect(s.approvals).toEqual([]);
    expect(await readFile(s.deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("asks nothing for a game that downloads anonymously", async () => {
    const s = await setup({ plan: gamePlan("vhserver") });
    expect(await requireSteamLogin(s.deps, s.plan)).toBeUndefined();
    const { looked, applied } = await install(s);
    expect(looked).toEqual([undefined]);
    expect(applied[0]?.secrets).toEqual({});
    expect(applied[0]?.plan.steps[0]?.params).not.toHaveProperty("steamLogin");
    expect(everything(s)).not.toMatch(/steam login/i);
  });

  it("sends the login only with the approved plan, and shows it nowhere", async () => {
    const s = await setup({ stored: login });
    const { looked, applied } = await install(s);
    // Compared on the server, so a change is noticed without a digest anywhere.
    expect(looked).toEqual([{ user: USER, password: PASSWORD }]);
    expect(applied[0]?.secrets).toEqual({ steamUser: USER, steamPassword: PASSWORD });
    expect(applied[0]?.plan.steps[0]?.params.steamLogin).toBe("written");
    expect(JSON.stringify(applied[0]?.plan)).not.toContain(PASSWORD);
    expect(s.approvals).toHaveLength(1);
    expect(s.approvals[0]?.details).toContain("write the game's Steam login");
    expect(s.approvals[0]?.details).toContain("on its command line");
    expect(everything(s)).not.toContain(PASSWORD);
  });

  it("makes the same plan for any two logins, so its hash tells nothing about them", async () => {
    const other = await setup({
      stored: { ...login, OPSCREW_GAME_STEAM_PASSWORD: fakeSecret("generic-password", "other") },
    });
    const one = await install(await setup({ stored: login }), absent, { planOnly: true });
    const two = await install(other, absent, { planOnly: true });
    expect(one.outcome?.hash).toBe(two.outcome?.hash);
    expect(one.applied).toEqual([]);
  });

  it("takes the login a script gives in OPSCREW_APP_ENV_FILE, and keeps it once approved", async () => {
    const s = await setup({ env: { OPSCREW_APP_ENV_FILE: "values.env" } });
    await writeFile(
      join(s.deps.paths.root, "values.env"),
      `OPSCREW_GAME_STEAM_USER=${USER}\nOPSCREW_GAME_STEAM_PASSWORD=${PASSWORD}\n`,
    );
    await install(s, absent, { planOnly: true });
    expect(await readSteamLogin(s.deps)).toEqual({});
    await install(s);
    expect(await readSteamLogin(s.deps)).toEqual(login);
  });

  it("stops at an encrypted OPSCREW_APP_ENV_FILE, and keeps nothing of it (116)", async () => {
    const s = await setup({ env: { OPSCREW_APP_ENV_FILE: "values.env" } });
    const value = dotenvxValue("steam");
    await writeFile(
      join(s.deps.paths.root, "values.env"),
      dotenvxFile([`OPSCREW_GAME_STEAM_USER=${USER}`, `OPSCREW_GAME_STEAM_PASSWORD=${value}`]),
    );
    const error = await errorOf(requireSteamLogin(s.deps, s.plan));
    expect(said(error)).toContain("values.env is encrypted with dotenvx");
    expect(said(error)).toContain("Decrypt it into a file outside the repository");
    expect(said(error)).not.toContain(value);
    expect(await readSteamLogin(s.deps)).toEqual({});
  });

  it("takes the login off the server when the game leaves native LinuxGSM and its files stay", async () => {
    const s = await setup({ plan: testPlan() });
    const { applied } = await install(
      s,
      { ...absent, userPresent: true, homePresent: true, steamLogin: "present" },
      { removing: true },
    );
    expect(applied[0]?.plan.steps[0]?.params).toMatchObject({ remove: true, dropSteamLogin: true });
  });

  it("says so in drift, without a value", () => {
    const plan = gamePlan();
    const details = (steamLogin: LinuxGsmFacts["steamLogin"]) =>
      linuxGsmDifferences(plan, { ...absent, steamLogin })
        .map((difference) => difference.detail)
        .filter((detail) => detail.includes("Steam login"));
    expect(details("absent")).toEqual(["The game's Steam login isn't on the server."]);
    expect(details("different")[0]).toContain("differs from the one set on this computer");
    expect(details("same")).toEqual([]);
    expect(details("present")).toEqual([]);
  });

  it("is said by design, with the commands and the password's exposure", () => {
    const line = steamLoginDesignLine(gamePlan(), " --env staging") ?? "";
    expect(line).toContain("arma3server needs a Steam login");
    expect(line).toContain("`opscrew values set --env staging OPSCREW_GAME_STEAM_USER`");
    expect(line).toContain("`opscrew values set --env staging OPSCREW_GAME_STEAM_PASSWORD`");
    expect(line).toContain("command line");
    expect(steamLoginDesignLine(gamePlan("vhserver"), "")).toBeUndefined();
  });

  it("is in the recovery copy, private and masked", async () => {
    const s = await setup({ stored: login });
    const path = "home/steam_login.json";
    expect(isCopyPath(path)).toBe(true);
    expect(fileMode(path)).toBe(0o600);
    const files = await readLocalFiles(s.deps.paths, s.deps.redactor);
    expect(Object.keys(files)).toContain(path);
    registerGeneratedValues(s.deps.redactor, files, new Set());
    expect(s.deps.redactor.redact(`it is ${PASSWORD}`)).not.toContain(PASSWORD);
  });
});

describe("changing the login with `opscrew values` (#636)", () => {
  it("stores each value on this computer only, lists it as a secret and removes it", async () => {
    const s = await setup();
    await changeSteamLogin(s.deps, {
      set: { OPSCREW_GAME_STEAM_USER: USER },
      unset: [],
    });
    expect(s.deps.reporter.text()).toContain("The game needs both values");
    await changeSteamLogin(s.deps, {
      set: { OPSCREW_GAME_STEAM_PASSWORD: PASSWORD },
      unset: [],
    });
    expect(await readSteamLogin(s.deps)).toEqual(login);
    expect(await steamLoginRows(s.deps, s.plan)).toEqual([
      { name: "OPSCREW_GAME_STEAM_USER", secret: true, source: "user", set: true },
      { name: "OPSCREW_GAME_STEAM_PASSWORD", secret: true, source: "user", set: true },
    ]);
    await changeSteamLogin(s.deps, { set: {}, unset: ["OPSCREW_GAME_STEAM_USER"] });
    expect(await readSteamLogin(s.deps)).toEqual({ OPSCREW_GAME_STEAM_PASSWORD: PASSWORD });
    expect(s.deps.reporter.text()).not.toContain(PASSWORD);
  });

  it("changes nothing with planOnly, or for a value the server's file can't take", async () => {
    const s = await setup();
    await changeSteamLogin(s.deps, {
      set: { OPSCREW_GAME_STEAM_USER: undefined },
      unset: [],
      planOnly: true,
    });
    const bad = `${PASSWORD}\nsteamuser=other`;
    const error = await errorOf(
      changeSteamLogin(s.deps, { set: { OPSCREW_GAME_STEAM_PASSWORD: bad }, unset: [] }),
    );
    expect(error.message).toContain("line break");
    expect(said(error)).not.toContain(PASSWORD);
    await expect(readFile(steamLoginFile(s.deps), "utf8")).rejects.toThrow();
  });

  it("refuses what doesn't go with it", async () => {
    const s = await setup();
    const set = ["OPSCREW_GAME_STEAM_USER"];
    const check = (change: object, plan = s.plan) =>
      errorOf(checkSteamLoginChange(s.deps, plan, { set, unset: [], ...change }));
    expect((await check({ set: [...set, "API_URL"] })).message).toContain("API_URL isn't");
    expect((await check({ plain: true })).message).toContain("--plain");
    expect((await check({ redeploy: true })).message).toContain("--redeploy");
    expect((await check({}, gamePlan("vhserver"))).message).toContain("no game that needs");
    await checkSteamLoginChange(s.deps, s.plan, { set, unset: [] });
  });

  it("still removes a login left from another game", async () => {
    const s = await setup({ plan: gamePlan("vhserver"), stored: login });
    await checkSteamLoginChange(s.deps, s.plan, { set: [], unset: ["OPSCREW_GAME_STEAM_USER"] });
    expect(await steamLoginRows(s.deps, s.plan)).toHaveLength(2);
  });
});

describe("opscrew game steam-guard (#636)", () => {
  const guard = async (
    s: Awaited<ReturnType<typeof setup>>,
    options: Parameters<typeof runSteamGuard>[1] = {},
  ) => {
    const applied: { plan: HostPlan; options: ApplyOptions }[] = [];
    const run = runSteamGuard(s.deps, {
      services: { remote },
      apply: async (_remote, plan, applyOptions) => {
        applied.push({ plan, options: applyOptions });
        return { planHash: hostPlanHash(plan), applied: ["steam-login"], skipped: [], results: [] };
      },
      ...options,
    });
    return { run, applied };
  };

  it("asks for the code after the approval and sends it to the server once", async () => {
    const s = await setup({ stored: login, interactive: true });
    let approvalsAtCode = -1;
    const { run, applied } = await guard(s, {
      askCode: async () => {
        approvalsAtCode = s.approvals.length;
        return ` ${CODE} `;
      },
    });
    const result = await run;
    expect(approvalsAtCode).toBe(1);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.options.secrets).toEqual({
      steamUser: USER,
      steamPassword: PASSWORD,
      steamGuardCode: CODE,
    });
    expect(applied[0]?.options.approvedHash).toBe(result.hash);
    expect(result.next.join()).toContain("opscrew provision");
    for (const secret of [PASSWORD, CODE]) {
      expect(everything(s)).not.toContain(secret);
      expect(JSON.stringify(applied[0]?.plan)).not.toContain(secret);
    }
    expect(await readFile(steamLoginFile(s.deps), "utf8")).not.toContain(CODE);
  });

  it("tells a script which command to run, and changes nothing", async () => {
    const s = await setup({ stored: login });
    const { run, applied } = await guard(s);
    const error = await errorOf(run);
    expect(error.code).toBe("INTERACTIVE_REQUIRED");
    expect(error.hint).toContain("opscrew game steam-guard");
    expect(applied).toEqual([]);
    expect(s.approvals).toEqual([]);
  });

  it("only shows its plan with planOnly", async () => {
    const s = await setup({ stored: login });
    const { run, applied } = await guard(s, { planOnly: true });
    expect((await run).hash).toMatch(/^[0-9a-f]{64}$/);
    expect(applied).toEqual([]);
  });

  it("refuses a code that isn't one, a missing login and a game without one", async () => {
    const askCode = async () => 'AB"; quit';
    const s = await setup({ stored: login, interactive: true });
    const wrong = await guard(s, { askCode });
    expect((await errorOf(wrong.run)).message).toContain("4 to 10 letters and digits");
    expect(wrong.applied).toEqual([]);
    const unset = await guard(await setup({ interactive: true }), { askCode });
    expect((await errorOf(unset.run)).code).toBe("CREDENTIALS_MISSING");
    const other = await guard(await setup({ plan: gamePlan("vhserver") }), { askCode });
    expect((await errorOf(other.run)).message).toContain("no game that needs a Steam login");
  });

  it("refuses --redeploy-now on Steam login variables just like --redeploy (T12103)", async () => {
    const s = await setup({ stored: login });
    const err = await errorOf(
      checkSteamLoginChange(s.deps, s.plan, {
        set: ["OPSCREW_GAME_STEAM_USER"],
        unset: [],
        redeployNow: true,
      }),
    );
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.message).toContain("--redeploy-now");
    expect(err.hint).toContain("Leave --redeploy-now out");
  });
});
