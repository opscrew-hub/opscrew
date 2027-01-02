// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
// #775: while the app is held, a pipeline of every host without GitHub's workflow stops at its first
// look at the server and writes nothing there: no login, no upload and no env file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noWebProcessPlan, testContext } from "../__fixtures__/plans";
import { serverPlan } from "./__fixtures__/plans";
import { fakeBin, shWorks } from "./__fixtures__/sh";
import { PIPELINES } from "./git-hosts";
import { ROLLBACK_TARGET_FILE, type ServerSteps, serverSteps } from "./pipeline-shell";

const HASH = "ab".repeat(32);
const IMAGE = `registry.example.com/acme/shop@sha256:${"cd".repeat(32)}`;
const HOSTS = [
  ["GitLab", { provider: "gitlab-ci", registry: "gitlab-registry" }],
  [
    "Azure DevOps",
    { provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" },
  ],
  ["Bitbucket", { provider: "bitbucket-pipelines", registry: "bitbucket-packages" }],
] as const;

const onCi = (plan: DeployPlan, cicd: Record<string, unknown>): DeployPlan =>
  DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, workflowPath: undefined, ...cicd } });
/** A native game with a database beside it, whose deploy uploads that one's files. */
const nativeGame = () => {
  const plan = noWebProcessPlan();
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, name: "shop" },
    services: serverPlan().services.filter(({ kind }) => kind === "postgres"),
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "mcserver" } },
  });
};

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opscrew-held-")).replaceAll("\\", "/");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Runs `lines` on a server that says `hold` to the look at its hold; what it ran there besides. */
function run(lines: string[], hold: string, onServer: boolean) {
  const app = `${work}/srv/apps/shop`;
  mkdirSync(`${app}/.snapshots`, { recursive: true });
  if (hold !== "") writeFileSync(`${app}/.snapshots/.held`, hold);
  writeFileSync(`${app}/app.env`, "OLD=1\n");
  const note = `echo "$*" >> "$WORK/changed"`;
  fakeBin(work, {
    // The server's shell, for what reads it; everything else is noted and not run.
    ssh: `#!/bin/sh
for last in "$@"; do :; done
case "$last" in
  "if "*"/.snapshots/.held ]"*) exec sh -c "$last" ;;
  *) ${note} ;;
esac`,
    scp: `#!/bin/sh\n${note}`,
    docker: `#!/bin/sh\n${note}`,
  });
  // As the job's shell has it: the app's folder on this machine instead of the server's.
  const script = lines.join("\n").replaceAll("/srv/apps/", `${work}/srv/apps/`);
  writeFileSync(`${work}/step.sh`, `${script}\n`);
  const ran = spawnSync(
    "sh",
    [
      "-c",
      'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; cd "$WORK" && exec sh "$WORK/step.sh"',
    ],
    {
      env: {
        ...process.env,
        WORK: work,
        HOME: work,
        APP_IMAGE: IMAGE,
        TARGET_IMAGE: IMAGE,
        REGISTRY_HOST: "registry.example.com",
        REGISTRY_USER: "u",
        REGISTRY_TOKEN: "t",
      },
      encoding: "utf8",
    },
  );
  const changed = existsSync(`${work}/changed`) ? readFileSync(`${work}/changed`, "utf8") : "";
  return {
    status: ran.status,
    output: ran.stdout + ran.stderr,
    changed: changed.split("\n").filter((line) => line !== ""),
    appEnv: readFileSync(`${app}/app.env`, "utf8"),
    uploads: existsSync(`${app}/.upload`),
    touched: existsSync(`${work}/${ROLLBACK_TARGET_FILE}`),
    onServer,
  };
}

const steps = (plan: DeployPlan, onServer: boolean): ServerSteps =>
  serverSteps(plan, testContext(), {
    files: false,
    registryUser: "REGISTRY_USER",
    registryToken: "REGISTRY_TOKEN",
    sshDir: `${work}/ssh`,
    onServer,
    pinnedTarget: { host: "203.0.113.7", knownHosts: "203.0.113.7 ssh-ed25519 AAAA" },
  });
const toServer = (s: ServerSteps, mode: string) =>
  s.toServer({ guards: [], checks: [], pulled: [], args: `"$APP_IMAGE" ${mode}`, report: "r.env" });

describe.skipIf(!shWorks()).each(HOSTS)("a held app's pipeline on %s", (_name, cicd) => {
  it.each([
    ["the deploy", false, (s: ServerSteps) => toServer(s, "deploy")],
    ["the rollback", false, (s: ServerSteps) => toServer(s, "rollback")],
    ["the deploy on the server itself", true, (s: ServerSteps) => toServer(s, "deploy")],
  ] as const)("%s writes nothing", (_what, onServer, lines) => {
    const plan = onCi(serverPlan(), cicd);
    for (const id of [HASH, "edge-origin-token"]) {
      const held = run(lines(steps(plan, onServer)), `rotation ${id}\n`, onServer);
      expect(held.status, held.output).toBe(1);
      // A rotation with a name has no undo, which the sentence leaves open.
      expect(held.output).toContain(
        `OpsCrew changed nothing on the server: a credential rotation holds the app (the rotation ${id}), so a credential may be changed only in part: on the computer that began it, finish it with opscrew rotate <name>, its command, or where it can be undone put the old values back with opscrew rotate <name> --undo, then try again.`,
      );
      expect(held.output).toContain("opscrew-deployed: prod none held");
      expect(held).toMatchObject({
        changed: [],
        appEnv: "OLD=1\n",
        uploads: false,
        touched: false,
      });
    }
  });

  it("the check of a native game with a database writes nothing", () => {
    const plan = onCi(nativeGame(), cicd);
    const held = run(steps(plan, false).checkLinuxGsm(), `rotation ${HASH}\n`, false);
    expect(held.status, held.output).toBe(1);
    expect(held.output).toContain("a credential rotation holds the app");
    expect(held).toMatchObject({ changed: [], appEnv: "OLD=1\n", uploads: false });
  });

  it("goes on without a hold", () => {
    const plan = onCi(serverPlan(), cicd);
    expect(run(toServer(steps(plan, false), "deploy"), "", false).changed.length).toBeGreaterThan(
      1,
    );
  });
});

describe("the first pipeline that checks a hold", () => {
  it("is named only where an earlier one wrote before it", () => {
    const since = Object.entries(PIPELINES).flatMap(([id, { checksHoldSince }]) =>
      checksHoldSince === undefined ? [] : [[id, checksHoldSince.template]],
    );
    expect(since).toEqual([
      ["gitlab-ci", "gitlab-deploy"],
      ["azure-pipelines", "azure-pipelines-deploy"],
      ["bitbucket-pipelines", "bitbucket-deploy"],
    ]);
  });
});
