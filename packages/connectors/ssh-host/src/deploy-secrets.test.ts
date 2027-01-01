// Feature 122: the store of an app's deploy secrets on its own server, and the host plan that
// writes it (T12202, FR-12203, FR-12204, SC-12203).
import {
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import {
  type DeploySecretsLook,
  deploySecretLines,
  deploySecretsToSend,
  planDeploySecrets,
  planDeploySecretsRemoval,
  readDeploySecrets,
} from "./deploy-secrets";
import { hostPlanHash } from "./hash";
import { stepScripts } from "./steps";
import type { HostPlan } from "./types";

const V1 = "aaaa1111bbbb2222";
const V2 = "cccc3333dddd4444";
const NONE: DeploySecretsLook = { state: "none", names: [], same: [] };

/** A set of deploy secrets; each `turn` has other values, but for the empty one. */
const values = (turn = 1) => ({
  OPSCREW_APP_ENV: `STRIPE=${fakeSecret("stripe-live-key")}${turn}\nEMPTY=\n`,
  OPSCREW_ORIGIN_TLS: `-----BEGIN X-----\n${fakeSecret("cloudflare-token")}${turn}\n-----END X-----\n`,
  OPSCREW_RELEASE_DB_ENV: "",
});

describe("the plan that writes the deploy secrets (122, FR-12204)", () => {
  it("names which are new, changed, removed and unchanged, with the version id", () => {
    const plan = planDeploySecrets("shop", {
      version: V2,
      look: {
        state: "whole",
        version: V1,
        names: ["OPSCREW_APP_ENV", "OPSCREW_BASIC_AUTH", "OPSCREW_AGENT_TOKEN", "OPSCREW_OLD"],
        same: ["OPSCREW_BASIC_AUTH"],
      },
      given: ["OPSCREW_APP_ENV", "OPSCREW_BASIC_AUTH", "OPSCREW_ORIGIN_TLS"],
      keep: ["OPSCREW_AGENT_TOKEN"],
    });
    const [step] = plan.steps;
    expect(step).toMatchObject({ id: "deploy-secrets", state: "change", scope: "app" });
    expect(step?.title).toContain(V2);
    expect(step?.reason).toBe(
      "new: OPSCREW_ORIGIN_TLS; changed: OPSCREW_APP_ENV; removed: OPSCREW_OLD; unchanged: OPSCREW_AGENT_TOKEN, OPSCREW_BASIC_AUTH",
    );
    expect(deploySecretsToSend(plan)).toEqual(["OPSCREW_APP_ENV", "OPSCREW_ORIGIN_TLS"]);
  });

  it("changes nothing when the store has the same set", () => {
    const names = ["OPSCREW_APP_ENV"];
    const look: DeploySecretsLook = { state: "whole", version: V1, names, same: names };
    const plan = planDeploySecrets("shop", { version: V1, look, given: names, keep: [] });
    expect(plan.steps[0]?.state).toBe("in-place");
    expect(deploySecretsToSend(plan)).toEqual([]);
  });

  it("writes everything again where the store is damaged", () => {
    const look: DeploySecretsLook = { state: "damaged", names: [], same: [] };
    const given = ["OPSCREW_APP_ENV"];
    const plan = planDeploySecrets("shop", { version: V2, look, given, keep: [] });
    expect(plan.steps[0]?.reason).toContain("damaged");
    expect(plan.steps[0]?.reason).not.toContain("not kept");
    expect(deploySecretsToSend(plan)).toEqual(given);
    // One this computer doesn't know can't be taken over from there.
    const lost = planDeploySecrets("shop", {
      ...{ version: V2, look, given },
      keep: ["OPSCREW_AGENT_TOKEN"],
    });
    expect(lost.steps[0]?.reason).toContain("every secret this computer has is written again");
    expect(lost.steps[0]?.reason).toContain(
      "not kept if it was there, since this computer doesn't have it: OPSCREW_AGENT_TOKEN",
    );
  });

  it("has something to do when a cut-off write left another set's folder", () => {
    const names = ["OPSCREW_APP_ENV"];
    const look: DeploySecretsLook = {
      ...{ state: "whole", version: V1, names, same: names },
      left: true,
    };
    const plan = planDeploySecrets("shop", { version: V2, look, given: names, keep: [] });
    expect(plan.steps[0]).toMatchObject({
      state: "change",
      reason: "what a cut-off write left of another set is removed; unchanged: OPSCREW_APP_ENV",
    });
    expect(deploySecretsToSend(plan)).toEqual([]);
    expect(planDeploySecretsRemoval("shop", { ...NONE, left: true }).steps[0]?.state).toBe(
      "change",
    );
  });

  it("has a hash that covers the names and the version id, and no value", () => {
    const plan = (given: string[], version: string) =>
      planDeploySecrets("shop", { version, look: NONE, given, keep: [] });
    const first = plan(["OPSCREW_APP_ENV"], V1);
    // Two sets of other values make the same plan: nothing of a value is in it.
    expect(hostPlanHash(plan(["OPSCREW_APP_ENV"], V1))).toBe(hostPlanHash(first));
    expect(hostPlanHash(plan(["OPSCREW_APP_ENV"], V2))).not.toBe(hostPlanHash(first));
    expect(hostPlanHash(plan(["OPSCREW_BASIC_AUTH"], V1))).not.toBe(hostPlanHash(first));
  });

  it("refuses a step whose parameters aren't a plan's own", () => {
    const plan = planDeploySecrets("shop", {
      version: V1,
      look: NONE,
      given: ["OPSCREW_APP_ENV"],
      keep: [],
    });
    const [step] = plan.steps;
    if (step === undefined) throw new Error("no step");
    for (const params of [
      { ...step.params, write: "../../etc/passwd" },
      { ...step.params, version: "x; rm -rf /" },
      { ...step.params, runAs: "ana" },
    ]) {
      expect(() => stepScripts(plan, { ...step, params })).toThrow('"deploy-secrets" step');
    }
  });
});

describe("the plan that removes the deploy secrets (122, FR-12210)", () => {
  it("names what goes, sends nothing, and has nothing to do without a store", () => {
    const look: DeploySecretsLook = {
      state: "whole",
      version: V1,
      names: ["OPSCREW_B", "OPSCREW_A"],
      same: [],
    };
    const plan = planDeploySecretsRemoval("shop", look);
    expect(plan.steps[0]).toMatchObject({
      state: "change",
      reason: "removed: OPSCREW_A, OPSCREW_B",
      params: { version: "", before: V1 },
    });
    expect(deploySecretsToSend(plan)).toEqual([]);
    expect(planDeploySecretsRemoval("shop", NONE).steps[0]?.state).toBe("in-place");
  });
});

/** Runs the host adapter's commands in the harness, as the login it is. */
function shellRemote(shell: ShellHarness) {
  const sent: { command: string; input: string | undefined }[] = [];
  const remote = {
    run: async (command: string, options?: { input?: string }) => {
      sent.push({ command, input: options?.input });
      // `sh -c '<script>'`, as the login's shell reads it.
      const script = command
        .replace(/^sh -c '/, "")
        .replace(/'$/, "")
        .replaceAll("'\\''", "'");
      const result = shell.run(script, options?.input);
      return {
        exitCode: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: false,
      };
    },
  } as unknown as RemoteExec;
  return { remote, sent };
}

// A link, an owner and modes: what Git Bash doesn't have.
describe.skipIf(process.platform === "win32")("the store in a real shell (122, FR-12203)", () => {
  let shell: ShellHarness;
  beforeEach(() => {
    shell = new ShellHarness();
    shell.stub("id", `if [ "$1" = -un ]; then echo deploy; else exec /usr/bin/id "$@"; fi`);
    shell.write("/srv/apps/shop/compose.yaml", "services: {}\n");
  });
  afterEach(() => shell.dispose());

  const folder = () => shell.native("/srv/apps/shop");
  const inStore = (name: string) => shell.read(`/srv/apps/shop/.deploy-secrets/${name}`);
  const sets = () => readdirSync(folder()).filter((name) => /^\.deploy-secrets-/.test(name));

  async function planned(
    set: Record<string, string>,
    version: string,
    keep: readonly string[] = [],
  ): Promise<HostPlan> {
    const look = await readDeploySecrets(shellRemote(shell).remote, "shop", set);
    return planDeploySecrets("shop", { version, look, given: Object.keys(set), keep });
  }

  async function write(
    set: Record<string, string>,
    version: string,
    keep: readonly string[] = [],
    plan?: HostPlan,
  ) {
    const approved = plan ?? (await planned(set, version, keep));
    const { remote, sent } = shellRemote(shell);
    const send = Object.fromEntries(
      deploySecretsToSend(approved).map((name) => [name, set[name] ?? ""]),
    );
    const result = await applyHostPlan(remote, approved, {
      approvedHash: hostPlanHash(approved),
      command: "opscrew provision",
      secrets: { deploySecrets: send },
      verifyLogin: async () => true,
    });
    return { plan: approved, result, sent };
  }

  it("writes each secret to its own file, for the deploy user alone, and says it is there", async () => {
    const set = values();
    const { plan, result, sent } = await write(set, V1);
    expect(result.applied).toEqual(["deploy-secrets"]);
    for (const [name, value] of Object.entries(set)) expect(inStore(name)).toBe(value);
    expect(lstatSync(`${folder()}/.deploy-secrets`).isSymbolicLink()).toBe(true);
    expect(statSync(`${folder()}/.deploy-secrets`).mode & 0o777).toBe(0o700);
    expect(statSync(`${folder()}/.deploy-secrets/OPSCREW_APP_ENV`).mode & 0o777).toBe(0o600);

    const look = await readDeploySecrets(shellRemote(shell).remote, "shop", set);
    expect(look).toMatchObject({ state: "whole", version: V1, names: Object.keys(set).sort() });
    expect(look.same.sort()).toEqual(Object.keys(set).sort());
    expect(look.time).toMatch(/^\d{4}-\d\d-\d\dT[\d:]{8}Z$/);

    // SC-12203: values travel on standard input alone.
    const seen = JSON.stringify([plan, result, sent.map(({ command }) => command)]);
    for (const value of Object.values(set).filter((text) => text !== "")) {
      for (const line of value.split("\n").filter((text) => text.length > 8)) {
        expect(seen).not.toContain(line);
      }
      expect(seen).not.toContain(Buffer.from(value).toString("base64"));
    }
  });

  it("replaces the set whole: changed and new ones sent, the rest taken over, old ones gone", async () => {
    const first = {
      ...values(),
      OPSCREW_AGENT_TOKEN: fakeSecret("cloudflare-token"),
      OPSCREW_OLD: "x",
    };
    await write(first, V1);
    const next = values(2);
    const { sent } = await write(next, V2, ["OPSCREW_AGENT_TOKEN"]);
    expect(inStore("OPSCREW_APP_ENV")).toBe(next.OPSCREW_APP_ENV);
    expect(inStore("OPSCREW_AGENT_TOKEN")).toBe(first.OPSCREW_AGENT_TOKEN);
    expect(inStore("OPSCREW_OLD")).toBeUndefined();
    expect(sets()).toEqual([`.deploy-secrets-${V2}`]);
    // One the server has already isn't sent again.
    const inputs = sent.map(({ input }) => input ?? "").join("");
    expect(inputs).toContain("OPSCREW_APP_ENV ");
    expect(inputs).not.toContain("OPSCREW_RELEASE_DB_ENV");
  });

  it.each([
    ["the values stop half way", (input: string) => input.slice(0, input.length - 40)],
    ["a value is missing", (input: string) => `${input.split("\n")[0]}\n`],
    ["no value arrives", () => ""],
  ])("leaves the old set whole when %s", async (_what, cut) => {
    const first = values();
    await write(first, V1);
    const plan = await planned(values(2), V2);
    const [step] = plan.steps;
    if (step === undefined) throw new Error("no step");
    const next = values(2);
    const sending = Object.fromEntries(
      deploySecretsToSend(plan).map((name) => [name, (next as Record<string, string>)[name] ?? ""]),
    );
    const run = shell.run(stepScripts(plan, step).apply, cut(deploySecretLines(sending)));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("nothing was written");
    for (const [name, value] of Object.entries(first)) expect(inStore(name)).toBe(value);
    expect(sets()).toEqual([`.deploy-secrets-${V1}`]);
    const look = await readDeploySecrets(shellRemote(shell).remote, "shop");
    expect(look).toMatchObject({ state: "whole", version: V1 });
  });

  it("leaves the old set whole when the disk takes no more, and when it stops before the switch", async () => {
    const first = values();
    await write(first, V1);
    for (const broken of ["base64", "sync", "ln"]) {
      const plan = await planned(values(2), V2);
      shell.stub(broken, "exit 1");
      await expect(write(values(2), V2, [], plan)).rejects.toThrow(OpsCrewError);
      rmSync(shell.native(`/bin/${broken}`));
      for (const [name, value] of Object.entries(first)) expect(inStore(name)).toBe(value);
      expect(readlinkSync(`${folder()}/.deploy-secrets`)).toBe(`.deploy-secrets-${V1}`);
      expect(sets()).toEqual([`.deploy-secrets-${V1}`]);
    }
  });

  it("finds what a kill between the switch and the cleanup left, and removes it with the next write", async () => {
    const set = values();
    await write(set, V1);
    const look = () => readDeploySecrets(shellRemote(shell).remote, "shop", set);
    expect((await look()).left).toBeUndefined();
    const old = `/srv/apps/shop/.deploy-secrets-${V2}`;
    shell.run(`cp -r /srv/apps/shop/.deploy-secrets-${V1} ${old}`);
    expect(await look()).toMatchObject({ state: "whole", version: V1, left: true });
    await write(set, "eeee5555ffff6666");
    expect(sets()).toEqual([".deploy-secrets-eeee5555ffff6666"]);
    expect(inStore("OPSCREW_APP_ENV")).toBe(set.OPSCREW_APP_ENV);
    expect((await look()).left).toBeUndefined();
    // A removal that was cut off: no store, and its folder.
    shell.run("rm /srv/apps/shop/.deploy-secrets");
    const cut = await look();
    expect(cut).toEqual({ ...NONE, left: true });
    await applyTo(planDeploySecretsRemoval("shop", cut));
    expect(sets()).toEqual([]);
    expect(await look()).toEqual(NONE);
  });

  it("writes nothing when the store changed since the plan was made", async () => {
    await write(values(), V1);
    const stale = await planned(values(2), V2);
    const other = values(3);
    await write(other, "eeee5555ffff6666");
    await expect(write(values(2), V2, [], stale)).rejects.toThrow("changed since this plan");
    expect(inStore("OPSCREW_APP_ENV")).toBe(other.OPSCREW_APP_ENV);
  });

  it("skips a plan that was applied already, whose connection was lost at the end", async () => {
    const set = values();
    const { plan } = await write(set, V1);
    const { result } = await write(set, V1, [], plan);
    expect(result.skipped).toEqual(["deploy-secrets"]);
  });

  it("calls a store damaged when a file is gone, others can read it or it isn't OpsCrew's, and mends it", async () => {
    const set = values();
    const breaks: (() => void)[] = [
      () => shell.run("rm /srv/apps/shop/.deploy-secrets/OPSCREW_APP_ENV"),
      () => shell.run("rm /srv/apps/shop/.deploy-secrets/version"),
      () => shell.run("chmod 644 /srv/apps/shop/.deploy-secrets/OPSCREW_APP_ENV"),
      () => shell.run("chmod 750 /srv/apps/shop/.deploy-secrets/"),
      () => shell.run("rm /srv/apps/shop/.deploy-secrets; mkdir /srv/apps/shop/.deploy-secrets"),
    ];
    for (const [at, damage] of breaks.entries()) {
      await write(set, `v${at}`.padEnd(16, "0"));
      damage();
      const look = await readDeploySecrets(shellRemote(shell).remote, "shop", set);
      expect(look, `break ${at}`).toEqual({ state: "damaged", names: [], same: [] });
      await write(set, `w${at}`.padEnd(16, "0"));
      expect(inStore("OPSCREW_APP_ENV")).toBe(set.OPSCREW_APP_ENV);
    }
  });

  it("writes as the deploy user only, in an app's folder that is there", async () => {
    await expect(
      applyTo(
        planDeploySecrets("gone", { version: V1, look: NONE, given: ["OPSCREW_A"], keep: [] }),
      ),
    ).rejects.toThrow("isn't there");
    shell.stub("id", "echo root");
    await expect(
      applyTo(
        planDeploySecrets("shop", { version: V1, look: NONE, given: ["OPSCREW_A"], keep: [] }),
      ),
    ).rejects.toThrow("as the login deploy");
    expect(existsSync(`${folder()}/.deploy-secrets`)).toBe(false);
  });

  it("says which set the last deploy that worked read", async () => {
    await write(values(), V1);
    const look = () => readDeploySecrets(shellRemote(shell).remote, "shop", {});
    expect((await look()).used).toBeUndefined();
    shell.write("/srv/apps/shop/.deploy-secrets.used", `${V1}\n`);
    await write(values(2), V2);
    expect(await look()).toMatchObject({ version: V2, used: V1 });
    shell.write("/srv/apps/shop/.deploy-secrets.used", "not an id\n");
    expect((await look()).used).toBeUndefined();
  });

  it("removes the store whole, and not one that changed since the plan was made", async () => {
    await write(values(), V1);
    shell.write("/srv/apps/shop/.deploy-secrets.used", `${V1}\n`);
    const old = planDeploySecretsRemoval(
      "shop",
      await readDeploySecrets(shellRemote(shell).remote, "shop", {}),
    );
    await write(values(2), V2);
    await expect(applyTo(old)).rejects.toThrow("nothing was removed");
    expect(inStore("OPSCREW_APP_ENV")).toBe(values(2).OPSCREW_APP_ENV);
    const plan = planDeploySecretsRemoval(
      "shop",
      await readDeploySecrets(shellRemote(shell).remote, "shop", {}),
    );
    await applyTo(plan);
    expect(readdirSync(folder()).sort()).toEqual([".deploy-secrets.lock", "compose.yaml"]);
    expect((await applyTo(plan)).skipped).toEqual(["deploy-secrets"]);
  });

  async function applyTo(plan: HostPlan) {
    return applyHostPlan(shellRemote(shell).remote, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      secrets: { deploySecrets: { OPSCREW_A: "x" } },
      verifyLogin: async () => true,
    });
  }

  it("tells an empty folder from a store", async () => {
    writeFileSync(`${folder()}/app.env`, "");
    expect(await readDeploySecrets(shellRemote(shell).remote, "shop", values())).toEqual(NONE);
  });
});

describe("reading the store over SSH (122)", () => {
  it("says nothing of the command that carried the values when it fails", async () => {
    const value = fakeSecret("cloudflare-token");
    const remote = {
      run: async () => {
        throw new Error(`stdin was ${value}`);
      },
    } as unknown as RemoteExec;
    const error = await readDeploySecrets(remote, "shop", { OPSCREW_APP_ENV: value }).catch(
      (thrown: unknown) => thrown as OpsCrewError,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).cause).toBeUndefined();
    expect(String((error as OpsCrewError).message)).not.toContain(value);
  });

  it("becomes the deploy user where the login is root or has sudo", async () => {
    const seen: string[] = [];
    const remote = {
      run: async (command: string) => {
        seen.push(command);
        return { exitCode: 0, stdout: "state=none\n", stderr: "" };
      },
    } as unknown as RemoteExec;
    await readDeploySecrets(remote, "shop", {});
    await readDeploySecrets(remote, "shop", {}, "sudo");
    expect(seen[0]).not.toContain("runuser");
    expect(seen[1]).toMatch(/^sudo -n sh -c .*runuser -u deploy --/);
    const change = {
      version: V1,
      look: NONE,
      given: ["OPSCREW_A"],
      keep: [],
      runAs: "root",
    } as const;
    const [step] = planDeploySecrets("shop", change).steps;
    if (step === undefined) throw new Error("no step");
    expect(stepScripts(planDeploySecrets("shop", change), step).asDeploy).toBe(true);
  });

  it("refuses a name or a value the store can't take, without showing it", async () => {
    const remote = {} as RemoteExec;
    const sets: Record<string, string>[] = [{ "../x": "a" }, { OPSCREW_A: "a\0b" }, { PATH: "a" }];
    for (const set of sets) {
      await expect(readDeploySecrets(remote, "shop", set)).rejects.toThrow("starts with OPSCREW_");
    }
  });
});
