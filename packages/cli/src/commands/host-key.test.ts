import { readFile } from "node:fs/promises";
import { ensureDeployKey, serverAddressesFile } from "@opscrew/agents";
import {
  ED25519_FINGERPRINT,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  fingerprintOf,
  hostKeyBlob,
  OWN_IPV4,
  ownPlan,
  PUBLIC_CHANGES,
  preparedServerFacts,
} from "@opscrew/agents/testing";
import { Redactor, resolveProjectPaths } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { type DeployProject, deployProject } from "../ui/__fixtures__/deploy";
import { GIT, projectContext, run } from "../ui/__fixtures__/harness";
import {
  fakeHome,
  OwnRunner,
  ownProvisionServices,
  ownServices,
  recordOwnLogin,
} from "../ui/__fixtures__/own";

const WRONG = fingerprintOf(hostKeyBlob("ssh-ed25519", "someone-else"));

let project: DeployProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** A job on a fresh machine: the login is recorded (as `interview --answers` does), no key pinned. */
async function job() {
  const plan = DeployPlanSchema.parse({
    ...ownPlan({ domain: null, deployed: true }),
    observability: { beszel: { enabled: true, version: "0.18.7" } },
  });
  const p = await deployProject(plan);
  project = p;
  await recordOwnLogin(p);
  const paths = resolveProjectPaths(p.root, { env: p.env });
  await ensureDeployKey(paths, new Redactor());
  const home = await fakeHome(p);
  const files = async () => [
    await readFile(paths.files.knownHosts, "utf8").catch(() => undefined),
    await readFile(serverAddressesFile(paths), "utf8"),
  ];
  /** One command of the job, with `OPSCREW_HOST_KEY` when given. */
  const command = async (args: string[], variable?: string) => {
    const env = { ...p.env, ...(variable === undefined ? {} : { OPSCREW_HOST_KEY: variable }) };
    const runner = new OwnRunner();
    const ctx = projectContext({ ...p, env }, { services: { runner } });
    const host = new FakeHostServer(preparedServerFacts(paths.projectId));
    const own = ownServices(host, home);
    // Every command run on the server, over the admin login's fake shell or ssh.
    let shells = 0;
    withServices(ctx, {
      provision: ownProvisionServices(
        new FakeEngine({ changes: PUBLIC_CHANGES, planJson: {} }),
        new FakeGitHub(),
        {
          ...own,
          remote: (login) => {
            const shell = own.remote?.(login);
            if (shell === undefined) throw new Error("the fake has no admin shell");
            return {
              host: shell.host,
              run: (text, options) => {
                shells += 1;
                return shell.run(text, options);
              },
            };
          },
        },
      ),
    });
    const code = await run(ctx, ...args);
    const calls = (name: string) => runner.calls.filter(([called]) => called === name).length;
    return { code, ctx, logins: shells + calls("ssh"), scans: calls("ssh-keyscan") };
  };
  return { command, files };
}

/** One command of each kind that logs in to the user's own server (SC-11801). */
const KINDS: [string, string[]][] = [
  ["a read-only one", ["drift"]],
  ["a host plan", ["provision", "--plan-only", "--yes"]],
  ["the deploy user's login", ["addon", "status"]],
];

describe.skipIf(!GIT)("OPSCREW_HOST_KEY in a job with an empty home folder", () => {
  it.each(KINDS)("works with the right fingerprint: %s", async (_kind, args) => {
    const { command, files } = await job();
    const { code, ctx, logins } = await command(args, ED25519_FINGERPRINT);
    expect([0, 1], ctx.errors).toContain(code);
    expect(ctx.errors).not.toContain("host key");
    expect(logins).toBeGreaterThan(0);
    const [knownHosts, record] = await files();
    expect(knownHosts).toContain(`${OWN_IPV4} ssh-ed25519 `);
    expect(record).toContain(ED25519_FINGERPRINT);
  });

  it.each(KINDS)("stops with a wrong one before it logs in: %s", async (_kind, args) => {
    const { command, files } = await job();
    const before = await files();
    const { code, ctx, logins } = await command(args, WRONG);
    expect(code).not.toBe(0);
    expect(ctx.errors).toContain("the fingerprint you gave with OPSCREW_HOST_KEY");
    expect(ctx.errors).toContain(WRONG);
    expect(ctx.errors).toContain(ED25519_FINGERPRINT);
    expect(logins).toBe(0);
    expect(await files()).toEqual(before);
  });

  it.each(KINDS)("stops without one, naming both ways to give it: %s", async (_kind, args) => {
    const { command, files } = await job();
    const before = await files();
    const { code, ctx, logins } = await command(args);
    expect(code).not.toBe(0);
    expect(ctx.errors).toContain(ED25519_FINGERPRINT);
    expect(ctx.errors).toContain("the fingerprint on the server itself");
    expect(ctx.errors).toContain("--host-key");
    expect(ctx.errors).toContain("OPSCREW_HOST_KEY");
    expect(logins).toBe(0);
    expect(await files()).toEqual(before);
  });

  it.each(KINDS)("never replaces a pinned key: %s", async (_kind, args) => {
    const { command, files } = await job();
    await command(["drift"], ED25519_FINGERPRINT);
    const before = await files();
    expect(before[0]).toContain(OWN_IPV4);
    const { code, ctx, logins } = await command(args, WRONG);
    expect(code).not.toBe(0);
    expect(ctx.errors).toContain("Only --host-key replaces a pinned key");
    expect(logins).toBe(0);
    expect(await files()).toEqual(before);
  });

  it("lets --host-key win over the variable", async () => {
    const { command } = await job();
    const flag = await command(["drift", "--host-key", ED25519_FINGERPRINT], WRONG);
    expect([0, 1], flag.ctx.errors).toContain(flag.code);
    expect(flag.logins).toBeGreaterThan(0);
  });

  it("stops on a server the plan doesn't have before anything connects", async () => {
    const { command } = await job();
    const list = `${ED25519_FINGERPRINT},data=${WRONG}`;
    const runs = [
      await command(["drift"], list),
      await command(["drift", "--host-key", list]),
      await command(["addon", "status"], list),
    ];
    for (const { code, ctx, logins, scans } of runs) {
      expect(code).toBe(2);
      expect(ctx.errors).toContain(`the entry "data=${WRONG}"`);
      expect(ctx.errors).toContain("no server named data");
      expect([logins, scans]).toEqual([0, 0]);
    }
  });
});
