import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { sopsDotenv, sopsValue } from "@opscrew/core/testing";
import {
  DEPLOY_PAUSED_VARIABLE,
  PORTAINER_OFFSITE_VARIABLES,
  PORTAINER_STACK_VARIABLES,
} from "@opscrew/iac-templates";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { inEnvironment } from "../promote/__fixtures__/world";
import { r2Endpoint } from "../shared";
import { appEnvText } from "../shared/app-env";
import { PromotedWorkflow } from "../testing";
import { readAppValues, writeAppValues } from "../values/record";
import { BACKUPS_BUCKET } from "./buckets.fakes";
import {
  A_TUNNEL_TOKEN,
  APP_KEY,
  appEnv,
  B_PEM,
  ORIGIN_KEY,
  portainerFinishWorld,
  serverPointWorld,
} from "./finish.fakes";
import { backToA, lastCopyOnce, pointAtB } from "./finish-point";
import { finishWorld } from "./finish-removal.fakes";
import { environmentDeps } from "./texts";

describe.skipIf(!findExecutable("git"))("pointAtB on a server", () => {
  it("gives the deploy secrets B's values in one approval, names only, then deploys once", async () => {
    const w = await serverPointWorld();
    const point = await pointAtB(w.session, w.environment);
    expect(point).toMatchObject({ done: false, pointing: false });
    expect(point.asks?.hash).toMatch(/^[0-9a-f]{64}$/);

    await point.approve();
    expect(w.github.secrets.size).toBe(0);
    await point.secrets();
    expect(w.handler.requests.map((r) => [r.kind, r.title])).toEqual([
      [
        "github-secrets",
        "Give the deploy secrets of prod their values for the Cloudflare account New",
      ],
    ]);
    const [request] = w.handler.requests;
    expect(request?.planHash).toBe(point.asks?.hash);
    for (const name of ["OPSCREW_APP_ENV", "OPSCREW_OFFSITE_ENV", "OPSCREW_ORIGIN_TLS"]) {
      expect(request?.details).toContain(`  ${name}`);
    }
    // The app's settings keep everything but the bucket's key and endpoint, which are B's.
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnv(w.b.storage, w.fresh.id));
    const offsite = w.github.secrets.get("OPSCREW_OFFSITE_ENV") ?? "";
    expect(offsite).toContain(`=${r2Endpoint(w.fresh.id)}`);
    expect(offsite).toContain(`=${w.b.backups.secretAccessKey}`);
    expect(offsite).not.toContain(w.a.backups.secretAccessKey);
    expect(w.github.secrets.get("OPSCREW_ORIGIN_TLS")).toBe(`${B_PEM}${ORIGIN_KEY}`);
    expect(w.github.dispatches).toEqual([]);

    await point.deploy();
    expect(w.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(w.server.appEnv).toBe(appEnv(w.b.storage, w.fresh.id));

    // A run after it finds the app on B's values: nothing asked, nothing deployed again.
    const again = await pointAtB(w.session, w.environment);
    expect(again).toMatchObject({ done: true, pointing: true });
    expect(again.asks).toBeUndefined();
    await again.approve();
    await again.secrets();
    await again.deploy();
    expect(w.handler.requests).toHaveLength(1);
    expect(w.github.dispatches).toHaveLength(1);
    expect(w.leaks()).toBe(false);
  });

  it("stores nothing while the encrypted file and the last deploy differ (116)", async () => {
    const w = await serverPointWorld();
    w.server.encryptedNames = "STRIPE_SECRET_KEY\n";
    await expect(pointAtB(w.session, w.environment)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("has no environment.encryptedEnvFile"),
      hint: expect.stringContaining(
        "put it and its file back until the Cloudflare move is finished or aborted, and don't deploy before that",
      ),
    });
    const { plan } = w.environment;
    w.environment.plan = DeployPlanSchema.parse({
      ...plan,
      environment: { ...plan.environment, runner: "server", encryptedEnvFile: ".env.production" },
    });
    const { root } = environmentDeps(w.session, w.environment).paths;
    await writeFile(
      join(root, ".env.production"),
      sopsDotenv({ SENDGRID_KEY: sopsValue("point-names") }),
    );
    await expect(pointAtB(w.session, w.environment)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("(STRIPE_SECRET_KEY is gone)"),
    });
    // Turned on during the move: a deploy would write no names, so none is asked for.
    w.server.encryptedNames = undefined;
    await expect(pointAtB(w.session, w.environment)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.not.stringContaining("Deploy the app first"),
      hint: expect.stringContaining(
        "Take environment.encryptedEnvFile out of opscrew/plan.yaml until the Cloudflare move is finished or aborted",
      ),
    });
    expect(w.github.secrets.size).toBe(0);
    expect(w.handler.requests).toEqual([]);
  });

  it("never counts a deploy the pause would skip as done, and writes nothing for a promotion's", async () => {
    const since = "2026-11-20T11:00:00.000Z";
    const w = await serverPointWorld();
    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    w.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({ "shop/prod": { reason: "rotation", since, hash: "a".repeat(64) } }),
    );
    await expect(point.deploy()).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(w.github.dispatches).toEqual([]);
    expect((await pointAtB(w.session, w.environment)).done).toBe(false);
    w.github.variables.delete(DEPLOY_PAUSED_VARIABLE);
    await point.deploy();
    expect(w.github.dispatches).toHaveLength(1);
    expect((await pointAtB(w.session, w.environment)).done).toBe(true);

    const promoted = await serverPointWorld();
    const waits = await pointAtB(promoted.session, promoted.environment);
    promoted.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({ "shop/prod": { reason: "promote", since, db: "db" } }),
    );
    await expect(waits.approve()).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(promoted.handler.requests).toEqual([]);
    expect(promoted.github.secrets.size).toBe(0);
  });

  it("deploys the image a promoted environment runs, and stops before any change when it can't tell which", async () => {
    const w = await serverPointWorld();
    const running = `sha256:${"c".repeat(64)}`;
    const commit = "1".repeat(40);
    const { paths, plan } = w.environment;
    await writeArtifact(
      "plan",
      environmentPaths(paths, "staging").files.plan,
      inEnvironment(plan, "staging"),
    );
    w.environment.plan = DeployPlanSchema.parse({
      ...plan,
      environment: { deploySource: { from: "promote", source: "staging" } },
      cicd: { ...plan.cicd, branch: "release" },
    });
    w.github.promoted = new PromotedWorkflow("shop/prod");
    for (const image of ["", `ghcr.io/acme/shop@${running}`]) {
      // No deploy left an image there; then GitHub shows no build of the one that runs.
      w.server.image = image;
      const error = await pointAtB(w.session, w.environment).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect((error as OpsCrewError).message).toContain("Nothing was changed.");
      expect((error as OpsCrewError).hint).toContain("opscrew cloudflare move");
    }
    expect(w.handler.requests).toEqual([]);
    expect(w.github.secrets.size).toBe(0);

    w.github.registry.build(running, { runId: 501, commit });
    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    await point.deploy();
    expect(w.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(w.github.inputs).toEqual([{ digest: running, tag: `${commit}-staging` }]);
    expect(w.server.appEnv).toBe(appEnv(w.b.storage, w.fresh.id));
    expect((await pointAtB(w.session, w.environment)).done).toBe(true);
  });

  it("keeps OpsCrew's record of the app's values with the settings it stores (048)", async () => {
    const w = await serverPointWorld();
    const deps = environmentDeps(w.session, w.environment);
    await writeAppValues(deps, { app: { env: [] } }, { app: { STALE: "x" }, build: {} });
    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    const record = await readAppValues(deps);
    // Everything but the bucket's key, which OpsCrew keeps like a provider token (FR-1318).
    const stored = (w.github.secrets.get("OPSCREW_APP_ENV") ?? "")
      .split("\n")
      .filter((line) => !/^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)=/.test(line))
      .join("\n");
    expect(appEnvText(record?.app ?? {})).toBe(stored);
    expect(Object.keys(record?.app ?? {})).not.toContain("AWS_SECRET_ACCESS_KEY");
  });

  it("writes nothing when what it would write no longer has the approved hash, or without the approval", async () => {
    const w = await serverPointWorld();
    const point = await pointAtB(w.session, w.environment);
    const unapproved = await point.secrets().catch((e: unknown) => e);
    expect((unapproved as OpsCrewError).code).toBe("INTERNAL");
    await point.approve();
    // The server's settings changed since the approval.
    w.server.appEnv = `${w.server.appEnv}NEW_SETTING=1\n`;
    const error = await point.secrets().catch((e: unknown) => e);
    expect((error as OpsCrewError).message).toBe(
      "What the deploy secrets of prod would hold for the Cloudflare account New changed since you approved it, so OpsCrew wrote none of them.",
    );
    expect(w.github.secrets.size).toBe(0);
    expect(w.leaks((error as OpsCrewError).message)).toBe(false);
  });

  it("deploys again after a restore put A's bucket back on the server, forward and without a second approval", async () => {
    const w = await serverPointWorld();
    const before = w.server.appEnv;
    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    await point.deploy();
    w.server.appEnv = before;

    const again = await pointAtB(w.session, w.environment);
    // `pointing`: a window would copy A's older files over what the app wrote to B's bucket.
    expect(again).toMatchObject({ done: false, pointing: true });
    expect(again.asks).toBeUndefined();
    await again.approve();
    await again.secrets();
    await again.deploy();
    expect(w.handler.requests).toHaveLength(1);
    expect(w.github.dispatches).toHaveLength(2);
    expect(w.server.appEnv).toBe(appEnv(w.b.storage, w.fresh.id));
    expect(await pointAtB(w.session, w.environment)).toMatchObject({ done: true, pointing: true });
  });

  it("tells by each bucket variable whether the server reads B's bucket already", async () => {
    const w = await serverPointWorld();
    // B's key and endpoint, the lines in another order and another value beside them.
    w.server.appEnv = `ZZZ=1\n${appEnv(w.b.storage, w.fresh.id).split("\n").reverse().join("\n")}\n`;
    expect((await pointAtB(w.session, w.environment)).pointing).toBe(true);
    // B's key with A's endpoint: not yet.
    w.server.appEnv = appEnv(w.b.storage, w.old.id);
    expect((await pointAtB(w.session, w.environment)).pointing).toBe(false);
  });

  it("puts A's bucket settings back without a deploy or an approval, and keeps B's origin certificate", async () => {
    const w = await serverPointWorld();
    // No record of A's values: they are written (a write of B's may have stopped part-way), once.
    await backToA(w.session, w.environment);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnv(w.a.storage, w.old.id));
    const written = w.deps.audit.entries.length;
    await backToA(w.session, w.environment);
    expect(w.deps.audit.entries).toHaveLength(written);

    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    const asked = w.handler.requests.length;
    await backToA(w.session, w.environment);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnv(w.a.storage, w.old.id));
    const offsite = w.github.secrets.get("OPSCREW_OFFSITE_ENV") ?? "";
    expect(offsite).toContain(`=${r2Endpoint(w.old.id)}`);
    expect(offsite).toContain(`=${w.a.backups.secretAccessKey}`);
    expect(w.github.secrets.get("OPSCREW_ORIGIN_TLS")).toBe(`${B_PEM}${ORIGIN_KEY}`);
    expect(w.handler.requests).toHaveLength(asked);
    expect(w.github.dispatches).toEqual([]);

    // The next window asks for B's values again.
    const next = await pointAtB(w.session, w.environment);
    expect(next.asks?.hash).toBe(point.asks?.hash);
    expect(w.leaks()).toBe(false);
  });

  it("hides the app's secret values once it read them, never its bucket's name, region or endpoint", async () => {
    const w = await serverPointWorld();
    await pointAtB(w.session, w.environment);
    const shown = w.deps.redactor.redact(w.server.appEnv);
    expect(shown).not.toContain(APP_KEY);
    expect(shown).not.toContain(w.a.storage.secretAccessKey);
    for (const line of [
      "S3_BUCKET=shop-uploads",
      "AWS_REGION=auto",
      `AWS_ENDPOINT_URL_S3=${r2Endpoint(w.old.id)}`,
    ]) {
      expect(shown).toContain(line);
    }
  });

  it("stops plainly, naming no address, when the server's settings can't be read", async () => {
    const w = await serverPointWorld();
    w.session.services.remote = (host) => ({
      host,
      run: async () => ({ exitCode: 1, stdout: "", stderr: `cat: ${host}: Permission denied` }),
    });
    const error = await pointAtB(w.session, w.environment).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toBe(
      "OpsCrew could not read the app's settings on the app's server: cat: the app's server: Permission denied.",
    );
    expect(w.leaks((error as OpsCrewError).message)).toBe(false);
  });

  it("refuses when /srv/apps/<app>/app.env is missing and no local app_values.json exists, or when a container is still running", async () => {
    const w = await serverPointWorld();
    const inner = w.session.services.remote as (host: string) => {
      host: string;
      run: (
        cmd: string,
        opts?: unknown,
      ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
    };
    let runningContainers = "";
    w.session.services.remote = (host) => ({
      host,
      run: async (command, options) => {
        if (command === "cat /srv/apps/shop/app.env") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "cat: /srv/apps/shop/app.env: No such file or directory\n",
          };
        }
        if (command === "docker ps -q --filter label=com.docker.compose.project=shop") {
          return { exitCode: 0, stdout: runningContainers, stderr: "" };
        }
        return inner(host).run(command, options);
      },
    });
    // Without app_values.json, refusing prevents leaving OPSCREW_APP_ENV pointing at A's deleted bucket.
    await expect(pointAtB(w.session, w.environment)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("app_values.json"),
    });
    // When a container is running despite missing app.env, fail instead of skipping the bucket window.
    runningContainers = "deadbeef1234\n";
    await expect(pointAtB(w.session, w.environment)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("No such file or directory"),
    });
  });

  it("reconstructs OPSCREW_APP_ENV from recorded app_values.json when /srv/apps/<app>/app.env is missing and no container is running", async () => {
    const w = await serverPointWorld();
    const deps = environmentDeps(w.session, w.environment);
    await writeAppValues(deps, w.environment.plan, {
      app: {
        APP_KEY,
        AWS_ENDPOINT_URL_S3: r2Endpoint(w.old.id),
        AWS_REGION: "auto",
        S3_BUCKET: "shop-uploads",
      },
      build: {},
    });
    const inner = w.session.services.remote as (host: string) => {
      host: string;
      run: (
        cmd: string,
        opts?: unknown,
      ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
    };
    w.session.services.remote = (host) => ({
      host,
      run: async (command, options) => {
        if (command === "cat /srv/apps/shop/app.env") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "cat: /srv/apps/shop/app.env: No such file or directory\n",
          };
        }
        if (command === "docker ps -q --filter label=com.docker.compose.project=shop") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return inner(host).run(command, options);
      },
    });
    const point = await pointAtB(w.session, w.environment);
    expect(point).toMatchObject({ done: false, pointing: true });
    await point.approve();
    await point.secrets();
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnv(w.b.storage, w.fresh.id));
    expect(w.github.secrets.has("OPSCREW_ORIGIN_TLS")).toBe(true);
    expect(w.github.secrets.has("OPSCREW_OFFSITE_ENV")).toBe(true);
    await point.deploy();
    expect(w.github.dispatches).toEqual([]);
    const again = await pointAtB(w.session, w.environment);
    expect(again).toMatchObject({ done: true, pointing: true });
  });

  it("copies the snapshots' copies once more after the deploy, then never again", async () => {
    const w = await serverPointWorld();
    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    await point.deploy();
    expect(await lastCopyOnce(w.session, w.environment)).toBeUndefined();
    const copies = () => w.r2?.runs.filter((run) => run.verb === "copy").length;
    expect(copies()).toBe(1);
    expect(w.r2?.objects(w.fresh.id, BACKUPS_BUCKET).size).toBe(2);
    const asked = w.handler.requests.length;
    expect(await lastCopyOnce(w.session, w.environment)).toBeUndefined();
    expect(copies()).toBe(1);
    expect(w.handler.requests).toHaveLength(asked);
    expect(w.leaks()).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))("pointAtB in Portainer", () => {
  it("plans the app's stacks once with B's bucket keys and endpoints, approved by hash, values never shown", async () => {
    const w = await portainerFinishWorld();
    const point = await pointAtB(w.session, w.environment);
    expect(point).toMatchObject({ done: false, pointing: false });
    const hash = point.asks?.hash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(w.portainer.stacks).toEqual([]);

    await point.approve();
    expect(w.handler.requests.map((r) => [r.kind, r.planHash])).toEqual([["stack-apply", hash]]);
    await point.secrets();
    expect(w.portainer.stacks).toEqual([]);
    await point.deploy();
    const stack = w.appStack();
    const endpoint = r2Endpoint(w.fresh.id);
    const v = PORTAINER_OFFSITE_VARIABLES;
    expect(stack).toMatchObject({
      AWS_ACCESS_KEY_ID: w.keys.b.storage.accessKeyId,
      AWS_SECRET_ACCESS_KEY: w.keys.b.storage.secretAccessKey,
      AWS_ENDPOINT_URL_S3: endpoint,
      [v.endpoint]: endpoint,
      [v.accessKeyId]: w.keys.b.backups.accessKeyId,
      [v.secretAccessKey]: w.keys.b.backups.secretAccessKey,
      [PORTAINER_STACK_VARIABLES.tunnelToken]: A_TUNNEL_TOKEN,
    });
    const held = Object.values(stack);
    for (const key of Object.values(w.keys.a)) {
      expect(held).not.toContain(key.accessKeyId);
      expect(held).not.toContain(key.secretAccessKey);
    }

    // The stacks hold B's values now: nothing is planned or asked again.
    const again = await pointAtB(w.session, w.environment);
    expect(again).toMatchObject({ done: true, pointing: true });
    expect(again.asks).toBeUndefined();
    expect(w.handler.requests).toHaveLength(1);
    expect(await w.leaks()).toBe(false);
  });

  it("changes nothing in Portainer when its stack plan is refused", async () => {
    const w = await portainerFinishWorld();
    w.answers.approve = () => false;
    const point = await pointAtB(w.session, w.environment);
    const error = await point.approve().catch((e: unknown) => e);
    expect((error as OpsCrewError).code).toBe("APPROVAL_REFUSED");
    expect(await point.deploy().catch((e: unknown) => (e as OpsCrewError).code)).toBe("INTERNAL");
    expect((error as OpsCrewError).message).toContain("Nothing in Portainer was changed.");
    expect(w.portainer.stacks).toEqual([]);
    expect(await w.leaks((error as OpsCrewError).message)).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))("pointAtB elsewhere", () => {
  it("has nothing to point for a site or an own server without buckets or origin certificate", async () => {
    for (const target of ["site", "own"] as const) {
      const w = await finishWorld(target, { step: "prepared" });
      const point = await pointAtB(w.session, w.environment);
      expect(point).toMatchObject({ done: true });
      expect(point.asks).toBeUndefined();
      await point.approve();
      await point.secrets();
      await point.deploy();
      expect(w.handler.requests).toEqual([]);
      expect(w.github.dispatches).toEqual([]);
    }
  });
});
