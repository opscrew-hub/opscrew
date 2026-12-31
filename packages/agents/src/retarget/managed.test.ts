import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy/run";
import { runDrift } from "../drift/run";
import { runProvision } from "../provision/run";
import { STORAGE_KEY_VARS } from "../provision/storage";
import { rotateCloudAppSecrets } from "../rotate/cloud";
import { APP, DOMAIN, SERVER_IPV4 } from "../testing";
import { withBucket } from "../testing/storage";
import { caught, crashAfter, crashOn, everythingPrinted, run } from "./__fixtures__/assert";
import {
  abort,
  CLOUD_ADDRESS,
  CLOUDS,
  type CloudHarness,
  cloudHarness,
  finish,
  old,
  planOf,
  toSwitch,
  visits,
} from "./__fixtures__/cloud";
import type { RetargetOptions } from "./types";

const DATA = "orders before the move";

describe.skipIf(!findExecutable("git"))("moving an app from a server to AWS (feature 104)", () => {
  it("copies the data in a window, switches the domain, and finishes by deleting the server", async () => {
    const h = await cloudHarness();
    const first = await run(h, { to: "aws" });

    // Until the pull request is merged the old side serves, and nothing of it was touched.
    expect(first).toMatchObject({ step: "created", done: false });
    expect(first.next.join("\n")).toContain("OPSCREW_AWS_DEPLOY_ROLE_ARN = arn:aws:iam::");
    expect(old(h)).toMatchObject({ app: true, caddy: true, db: DATA });
    expect(visits(h)).toEqual([expect.stringContaining(`A ${SERVER_IPV4}`), expect.any(String)]);
    // The trial copy went there and out again.
    expect(h.sent).toEqual(["move-trial.dump"]);
    expect(h.jobs).toEqual(["look", "load move-trial", "look", "undo move-trial"]);
    expect(h.data).toMatchObject({ app: "empty", at: "none" });
    // First without HTTPS, then with it.
    expect(h.applied).toHaveLength(2);

    await h.merge();
    const switched = await run(h);
    expect(switched).toMatchObject({ step: "switched", done: true });
    // The first deploy had an empty database, the one of the window the app's data.
    expect(h.app.saw).toEqual(["empty", DATA]);
    expect(old(h).app).toBe(false);
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
    const moved = await planOf(h);
    expect(moved.target).toMatchObject({ provider: "aws" });
    expect(moved.retarget?.from.plan).toBeDefined();
    expect(moved.dns).toMatchObject({ provider: "cloudflare", domain: DOMAIN, proxied: false });

    const finished = await finish(h);
    expect(finished).toMatchObject({ step: "finished", done: true });
    // The app goes on: its deploys work.
    expect([...finished.next, h.reporter.text()].join("\n")).not.toContain("the deploy step fails");
    expect(h.destroyer.applied.map(({ kind }) => kind)).toContain("destroy");
    expect(h.infra.up).toBe(true);
    const plan = await planOf(h);
    expect(plan.retarget).toBeUndefined();
    expect(plan.infra.dir).toBe(h.plan.infra.dir);
    expect(existsSync(join(h.root, plan.infra.dir, "terraform.tfstate"))).toBe(true);
    expect(existsSync(join(h.root, `${plan.infra.dir}-moving`))).toBe(false);
    expect(existsSync(join(h.paths.stateDir, "moving"))).toBe(false);
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
    // What a restore would need stays gone, and no address of the bucket was shown.
    expect(everythingPrinted(h)).not.toContain("X-Signature");
  });

  it("binds the login there to the subject GitHub gives the repository's tokens (#753)", async () => {
    const h = await cloudHarness();
    h.github.subject = { immutable: true, prefix: "repo:acme@12/shop@34" };
    await run(h, { to: "aws" });
    const { dir } = (await planOf(h)).infra;
    const iam = await readFile(join(h.root, dir, "iam-oidc.tf"), "utf8");
    expect(iam).toContain('"repo:acme@12/shop@34:environment:prod"');
  });

  it("checks the repository's own id in the login there, for Google Cloud", async () => {
    const h = await cloudHarness({ cloud: "gcp" });
    const createdAt = "2020-01-01T00:00:00Z";
    h.github.identity = { fullName: "acme/shop", id: 34, ownerId: 12, createdAt };
    await run(h, { to: "gcp" });
    const { dir } = (await planOf(h)).infra;
    const iam = await readFile(join(h.root, dir, "iam.tf"), "utf8");
    expect(iam).toContain("assertion.repository == 'acme/shop' && assertion.repository_id == '34'");
  });

  it("asks a script for each plan by its hash, and for the downtime", async () => {
    const h = await cloudHarness({ interactive: false });
    const approve = async (options: RetargetOptions = {}) => {
      h.cli.approve = undefined;
      h.cli.allowDowntime = options.allowDowntime;
      let result = await run(h, options);
      const hashes: string[] = [];
      while (result.pendingPlanHash !== undefined && !hashes.includes(result.pendingPlanHash)) {
        const hash = result.pendingPlanHash;
        hashes.push(hash);
        h.cli.approve = hash;
        result = await run(h, { ...options, approvePlanHash: hash });
      }
      return { result, hashes };
    };
    const made = await approve({ to: "aws" });
    // Two applies and the record that proves the domain.
    expect(made.hashes).toHaveLength(3);
    expect(made.result).toMatchObject({ step: "created", done: false });
    await h.merge();
    const waits = await approve();
    expect(waits.result).toMatchObject({ step: "deployed", done: false });
    expect(waits.result.next.join("\n")).toContain("--allow-downtime");
    expect(old(h).app).toBe(true);
    const done = await approve({ allowDowntime: true });
    expect(done.result).toMatchObject({ step: "switched", done: true });
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
  });

  it("refuses what the cloud can't take, before anything is asked or made", async () => {
    const h = await cloudHarness();
    const [service] = h.plan.services;
    if (service?.kind !== "postgres") throw new Error("The app has a PostgreSQL database.");
    const plan = { ...h.plan, services: [{ ...service, version: "18" }] };
    await writeArtifact("plan", h.paths.files.plan, plan);
    expect((await caught(run(h, { to: "aws" }))).message).toContain("db is version 18");
    expect(h.cloud.calls).toEqual([]);
    expect(h.applied).toEqual([]);
    expect(h.handler.requests).toEqual([]);
    expect(await planOf(h)).toEqual(plan);
  });

  it("leaves the health check's longer wait out at the cloud, and brings it back on the way back (#617)", async () => {
    const h = await cloudHarness();
    const deploy = { ...h.plan.deploy, healthTimeoutSeconds: 600 };
    await writeArtifact("plan", h.paths.files.plan, { ...h.plan, deploy });
    expect(await run(h, { to: "aws" })).toMatchObject({ step: "created" });
    expect((await planOf(h)).deploy.healthTimeoutSeconds).toBeUndefined();
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect((await planOf(h)).deploy.healthTimeoutSeconds).toBe(600);
  });

  it("refuses an app whose web process must never run twice, before anything is asked or made", async () => {
    const h = await cloudHarness();
    const plan: DeployPlan = {
      ...h.plan,
      app: { ...h.plan.app, single: true },
      deploy: { ...h.plan.deploy, strategy: "recreate" },
    };
    await writeArtifact("plan", h.paths.files.plan, plan);
    expect((await caught(run(h, { to: "aws" }))).message).toContain("app.single");
    expect(h.cloud.calls).toEqual([]);
    expect(h.applied).toEqual([]);
    expect(h.handler.requests).toEqual([]);
  });

  it("changes nothing when the user doesn't start it", async () => {
    const h = await cloudHarness();
    const before = await readFile(h.paths.files.plan, "utf8");
    let summary: Parameters<NonNullable<RetargetOptions["confirmStart"]>>[0] | undefined;
    const error = await caught(
      run(h, {
        to: "aws",
        confirmStart: async (shown) => {
          summary = shown;
          return false;
        },
      }),
    );
    expect(error.message).toContain("Nothing was changed");
    expect(summary).toMatchObject({ to: { provider: "aws" } });
    expect(summary?.data).toEqual([expect.objectContaining({ owner: "db", copy: true })]);
    expect(await readFile(h.paths.files.plan, "utf8")).toBe(before);
    expect(h.applied).toEqual([]);
    expect(existsSync(join(h.paths.stateDir, "moving"))).toBe(false);
  });

  it.each(["started", "created", "deployed", "migrated", "switched"])(
    "goes on after it was cut right after %s",
    async (step) => {
      const h = await cloudHarness();
      crashAfter(h, step);
      const go = () => run(h).catch((error: Error) => error.message);
      let result = await run(h, { to: "aws" }).catch((error: Error) => error.message);
      let merged = false;
      for (let turn = 0; turn < 5 && !(typeof result === "object" && result.done); turn += 1) {
        if (typeof result === "object" && !merged) {
          await h.merge();
          merged = true;
        }
        result = await go();
      }
      expect(result).toMatchObject({ step: "switched", done: true });
      expect(h.app.saw.at(-1)).toBe(DATA);
      expect(old(h).app).toBe(false);
      expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
    },
  );

  it("starts the old app again when the copy fails in the window, and tries again later", async () => {
    const h = await cloudHarness();
    h.fail.job = (job, name) => (job === "load" && name === "move-window" ? "no-space" : undefined);
    await run(h, { to: "aws" });
    await h.merge();
    const error = await caught(run(h));
    expect(error.message).toContain("The maintenance window failed");
    expect(error.message).toContain("still serves");
    expect(old(h)).toMatchObject({ app: true, db: DATA });
    expect(visits(h)).toHaveLength(2);

    h.fail.job = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.app.saw.at(-1)).toBe(DATA);
  });

  it("starts the old app again after a run that was killed in the window", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    // Killed: not even the way back runs.
    crashOn(h, "stop app");
    h.hosts.fail = (_host, op) => (op.startsWith("start") ? new Error("killed") : undefined);
    await run(h).catch(() => undefined);
    h.hosts.fail = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(everythingPrinted(h)).toContain("An earlier run stopped in the maintenance window");
  });

  it("starts the old app again when the switch fails", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    crashAfter(h, "migrated");
    await run(h).catch(() => undefined);
    const original = h.services.sharedCloudflare?.createZoneRecords;
    const client = h.services.sharedCloudflare as unknown as Record<string, unknown>;
    client.createZoneRecords = async () => {
      throw new Error("cloudflare is down");
    };
    const error = await caught(run(h));
    expect(error.message).toContain("The switch failed");
    expect(old(h).app).toBe(true);
    client.createZoneRecords = original;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it("keeps where the edge's probe rule looks, for CloudFront in front of it later (#629)", async () => {
    const h = await cloudHarness();
    const plan = await planOf(h);
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      security: { ...plan.security, probeRule: "root" },
    });
    await run(h, { to: "aws" });
    expect((await planOf(h)).security.probeRule).toBe("root");
    expect((await planOf(h)).target.provider).toBe("aws");
  });

  it("goes back before the switch: nothing is left at the cloud, and the old plan is back", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.infra.up).toBe(false);
    expect(old(h)).toMatchObject({ app: true, caddy: true, db: DATA });
    const plan = await planOf(h);
    expect(plan.retarget).toBeUndefined();
    expect(plan.target).toEqual(h.plan.target);
    expect(plan.infra).toEqual(h.plan.infra);
    expect(visits(h)).toHaveLength(2);
    expect(existsSync(join(h.root, `${h.plan.infra.dir}-moving`))).toBe(false);
    expect(existsSync(join(h.paths.projectHomeDir, "moving"))).toBe(false);
  });

  it("goes back after the switch, with the domain's records as they were", async () => {
    const h = await cloudHarness();
    const before = visits(h);
    expect(await toSwitch(h)).toMatchObject({ step: "switched" });
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(old(h)).toMatchObject({ app: true, db: DATA });
    expect(visits(h).sort()).toEqual([...before].sort());
    expect(h.zone.records.filter(({ name }) => name === DOMAIN).every((r) => r.proxied)).toBe(true);
    expect(h.infra.up).toBe(false);
    expect((await planOf(h)).target).toEqual(h.plan.target);
    const asked = h.handler.requests.find(({ title }) => title.startsWith("Go back to"));
    expect(asked).toMatchObject({ kind: "cloudflare-apply", confirmPhrase: APP });
  });

  it("can no longer be aborted once --finish began, and --finish goes on", async () => {
    const h = await cloudHarness();
    await toSwitch(h);
    h.destroyer.script.applyOk = { destroy: false };
    expect((await caught(finish(h))).message).toContain("server is locked");
    h.destroyer.script.applyOk = {};
    expect((await caught(abort(h))).message).toContain("can no longer be aborted");
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
    expect((await planOf(h)).target.provider).toBe("aws");
  });

  it("keeps the other commands off both sides until the move ends", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    const calls = h.cloud.calls.length;
    const refused = {
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("A move to AWS"),
    };
    const { services } = h;
    await expect(runDestroy(h.deps, { services: {} })).rejects.toMatchObject(refused);
    await expect(runProvision(h.deps, { services })).rejects.toMatchObject(refused);
    await expect(runDrift(h.deps, { services: {} })).rejects.toMatchObject(refused);
    await expect(
      rotateCloudAppSecrets(h.deps, await planOf(h), ["STRIPE_SECRET_KEY"]),
    ).rejects.toMatchObject(refused);
    expect(h.cloud.calls).toHaveLength(calls);
    expect(h.infra.up).toBe(true);
    expect(old(h).app).toBe(true);
  });

  it("refuses to finish before the switch, and another cloud or a second start", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    expect((await caught(finish(h))).message).toContain("Traffic does not go to AWS yet");
    expect((await caught(run(h, { to: "hetzner" }))).message).toContain("already in progress");
    expect(old(h).app).toBe(true);
  });

  it("shows the records of a domain whose DNS the user manages, and waits for them", async () => {
    const h = await cloudHarness({ dns: "other", interactive: false });
    const go = async (options: RetargetOptions = {}) => {
      h.cli.approve = undefined;
      h.cli.allowDowntime = options.allowDowntime;
      let result = await run(h, options);
      for (let i = 0; i < 3 && result.pendingPlanHash !== undefined; i += 1) {
        h.cli.approve = result.pendingPlanHash;
        result = await run(h, { ...options, approvePlanHash: result.pendingPlanHash });
      }
      return result;
    };
    const proves = await go({ to: "aws" });
    expect(proves.next.join("\n")).toContain("_abc.shop.example.com");
    h.byHand.proved = true;
    expect(await go()).toMatchObject({ step: "created" });
    await h.merge();
    expect((await go()).next.join("\n")).toContain("until your DNS change has reached your users");
    const waits = await go({ allowDowntime: true });
    expect(waits).toMatchObject({ step: "migrated", done: false });
    expect(waits.next.join("\n")).toContain(CLOUD_ADDRESS);
    h.byHand.moved = true;
    expect(await go({ dnsSwitched: true })).toMatchObject({ step: "switched", done: true });

    // Back: the user's record first, and only then the cloud's side goes.
    const back = async () => {
      let result = await abort(h);
      for (let i = 0; i < 3 && result.pendingPlanHash !== undefined; i += 1) {
        h.cli.approve = result.pendingPlanHash;
        h.cli.confirm = APP;
        result = await abort(h, { approvePlanHash: result.pendingPlanHash });
      }
      return result;
    };
    const waiting = await back();
    expect(waiting.done).toBe(false);
    expect(waiting.next.join("\n")).toContain(`A ${DOMAIN} → ${SERVER_IPV4}`);
    expect(h.infra.up).toBe(true);
    h.byHand.moved = false;
    expect(await back()).toMatchObject({ step: "aborted", done: true });
    expect(h.infra.up).toBe(false);
  });

  it("copies a MySQL database, and takes the trial out with a dump of nothing", async () => {
    const h = await cloudHarness({ kind: "mysql" });
    expect(await toSwitch(h)).toMatchObject({ step: "switched", done: true });
    expect(h.sent).toEqual(["move-trial.sql", "move-empty.sql", "move-window.sql"]);
    expect(h.app.saw).toEqual(["empty", expect.stringContaining("orders.ibd")]);
    expect(old(h).app).toBe(false);
    // Before and after the switch the old side's data is as it was.
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(old(h).app).toBe(true);
  });

  it("moves an app without a database with no window, and stops the old one after the switch", async () => {
    const h = await cloudHarness({ postgres: false });
    expect(await toSwitch(h)).toMatchObject({ step: "switched", done: true });
    expect(h.jobs).toEqual([]);
    expect(old(h).app).toBe(false);
    expect(h.handler.requests.some(({ title }) => title.includes("maintenance"))).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))("moving an app to Google Cloud (feature 104)", () => {
  const { address } = CLOUDS.gcp;

  it("copies the data, points the domain at the load balancer, and finishes", async () => {
    const h = await cloudHarness({ cloud: "gcp" });
    const first = await run(h, { to: "gcp" });
    expect(first).toMatchObject({ step: "created", done: false });
    const next = first.next.join("\n");
    expect(next).toContain("GCP_WIF_PROVIDER = projects/1/");
    expect(next).toContain("GCP_PROJECT_ID = shop-project");
    expect(visits(h)).toContain(`A ${SERVER_IPV4}`);
    // Its load balancer serves HTTPS from the first apply on.
    expect(h.applied).toHaveLength(1);
    await h.merge();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.app.saw).toEqual(["empty", DATA]);
    expect(old(h).app).toBe(false);
    expect(visits(h)).toEqual([`A ${address}`]);
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
    expect(visits(h)).toEqual([`A ${address}`]);
    expect((await planOf(h)).target.provider).toBe("gcp");
  });

  it("goes back after the switch", async () => {
    const h = await cloudHarness({ cloud: "gcp" });
    const before = visits(h);
    expect(await toSwitch(h, { to: "gcp" })).toMatchObject({ step: "switched" });
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(visits(h).sort()).toEqual([...before].sort());
    expect(old(h)).toMatchObject({ app: true, db: DATA });
    expect(h.infra.up).toBe(false);
  });

  it("refuses an option without a load balancer, before anything is made", async () => {
    const h = await cloudHarness({ cloud: "gcp" });
    const error = await caught(run(h, { to: "gcp", option: "lean" }));
    expect(error.message).toContain("no load balancer that serves");
    expect(h.applied).toEqual([]);
    expect((await planOf(h)).target).toEqual(h.plan.target);
  });
});

describe.skipIf(!findExecutable("git"))("the files of an app that moves (feature 104)", () => {
  /** An app with a storage client, whose interview asked for a bucket that OpsCrew makes. */
  async function withFiles(cloud: "aws" | "azure" | "gcp", client: "s3" | "google" = "s3") {
    const h = await cloudHarness({ cloud });
    const { architecture, requirements } = h.paths.files;
    const found = await readArtifact("architecture", architecture);
    const facts = {
      ...found.facts,
      ...(client === "s3"
        ? {
            objectStorage: {
              client: "@aws-sdk/client-s3",
              presignedUploads: true,
              variables: ["S3_BUCKET"],
            },
          }
        : {
            googleStorage: {
              client: "@google-cloud/storage",
              presignedUploads: false,
              signsLinks: true,
              variables: ["GCS_BUCKET"],
            },
          }),
    };
    await writeArtifact("architecture", architecture, { ...found, facts });
    const asked = await readArtifact("requirements", requirements);
    await writeArtifact("requirements", requirements, {
      ...asked,
      keepExternalServices: { ...asked.keepExternalServices, s3: false },
    });
    return h;
  }
  const storageOf = async (h: Awaited<ReturnType<typeof cloudHarness>>) => {
    const { target } = await planOf(h);
    return "components" in target ? target.components.storage : undefined;
  };

  it.each([
    ["aws", "s3"],
    ["azure", "s3"],
    ["gcp", "s3"],
    ["gcp", "google"],
  ] as const)(
    "stay in the user's own storage: no empty bucket on %s (%s)",
    async (cloud, client) => {
      const h = await withFiles(cloud, client);
      expect(await toSwitch(h, { to: cloud })).toMatchObject({ step: "switched", done: true });
      expect(await storageOf(h)).toBeUndefined();
      const { app } = await planOf(h);
      expect(
        app.env.filter(({ name, source }) => source === "derived" && /BUCKET|AWS_/.test(name)),
      ).toEqual([]);
      expect(h.reporter.text()).toContain("The app's files stay in the storage it uses now");
      expect(await finish(h)).toMatchObject({ step: "finished", done: true });
      expect(await storageOf(h)).toBeUndefined();
    },
  );

  /** The same with its files in a bucket that OpsCrew made at the old provider. */
  async function withOldBucket(cloud: "aws" | "azure" | "gcp") {
    const h = await withFiles(cloud);
    const plan = withBucket(h.plan, "hetzner");
    plan.app.env.push({ name: "S3_BUCKET", secret: false, source: "derived" });
    await writeArtifact("plan", h.paths.files.plan, plan);
    const secretAccessKey = fakeSecret("aws-secret-access-key", "bucket");
    h.deps.env[STORAGE_KEY_VARS.accessKeyId] = fakeSecret("aws-access-key-id", "bucket");
    h.deps.env[STORAGE_KEY_VARS.secretAccessKey] = secretAccessKey;
    return { h, plan, secretAccessKey };
  }

  it.each(["aws", "azure", "gcp"] as const)(
    "stay in the bucket that OpsCrew made, whose settings go along to %s",
    async (cloud) => {
      const { h, secretAccessKey } = await withOldBucket(cloud);
      expect(await toSwitch(h, { to: cloud })).toMatchObject({ step: "switched", done: true });
      expect(await storageOf(h)).toBeUndefined();
      expect(Object.fromEntries(h.store)).toMatchObject({
        S3_BUCKET: "shop-uploads",
        AWS_REGION: "fsn1",
        AWS_ENDPOINT_URL_S3: "https://fsn1.your-objectstorage.com",
        AWS_SECRET_ACCESS_KEY: secretAccessKey,
      });
      expect(h.reporter.text()).toContain("The bucket shop-uploads stays where it is");
      const done = await finish(h);
      expect(done).toMatchObject({ step: "finished", done: true });
      expect(done.next.join("\n")).toContain("The bucket shop-uploads with the app's files");
      // Nothing offers to delete what the app goes on using.
      expect(`${h.reporter.text()}${done.next.join("\n")}`).not.toContain("--delete-data");
      expect(everythingPrinted(h)).not.toContain(secretAccessKey);
    },
  );

  it("stay in that bucket after an abort, which gives the old plan back", async () => {
    const { h, plan } = await withOldBucket("aws");
    expect(await toSwitch(h)).toMatchObject({ step: "switched", done: true });
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    const back = await planOf(h);
    expect(back.storage).toEqual(plan.storage);
    expect(back.app.env).toEqual(plan.app.env);
    expect(h.handler.requests.some(({ confirmPhrase }) => confirmPhrase === "shop-uploads")).toBe(
      false,
    );
  });
});

describe.skipIf(!findExecutable("git"))("moving an app to Azure (feature 104)", () => {
  const { address } = CLOUDS.azure;

  it("copies the data through the registry, and binds the domain after the switch", async () => {
    const h = await cloudHarness({ cloud: "azure" });
    const first = await run(h, { to: "azure" });
    expect(first).toMatchObject({ step: "created", done: false });
    const next = first.next.join("\n");
    expect(next).toContain("AZURE_CLIENT_ID = 00000000-");
    expect(next).toContain("AZURE_TENANT_ID = (your Azure tenant ID)");
    expect(visits(h)).toContain(`A ${SERVER_IPV4}`);
    expect(h.applied).toHaveLength(1);
    expect(h.infra.bound).toBe(false);
    expect(h.zone.records.map(({ type }) => type)).toContain("TXT");

    await h.merge();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.app.saw).toEqual(["empty", DATA]);
    expect(old(h).app).toBe(false);
    expect(visits(h)).toEqual([`CNAME ${address}`]);
    // Before the switch the app was asked by its own name at Azure.
    expect(new Set(h.probes.map((probe) => `${probe.address} ${probe.domain}`))).toEqual(
      new Set([`https://${address} undefined`]),
    );
    expect(h.applied).toHaveLength(2);
    expect(h.infra.bound).toBe(true);
    expect(h.bucket.size).toBe(0);
    const window = h.handler.requests.find(({ title }) => title.startsWith("Maintenance"));
    expect(window?.details).toContain("only once the domain leads there");
    expect(window?.details).toContain("HSTS");

    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
    // The domain is bound once.
    expect(h.applied).toHaveLength(2);
    expect((await planOf(h)).target.provider).toBe("azure");
  });

  it("waits for the user's own records, and asks a script for the plan that binds the domain", async () => {
    const h = await cloudHarness({ cloud: "azure", dns: "other", interactive: false });
    const step = async (options: RetargetOptions = {}) => {
      h.cli.approve = undefined;
      h.cli.allowDowntime = options.allowDowntime;
      const result = await run(h, options);
      if (result.pendingPlanHash === undefined) return result;
      h.cli.approve = result.pendingPlanHash;
      return run(h, { ...options, approvePlanHash: result.pendingPlanHash });
    };
    const proves = (await step({ to: "azure" })).next.join("\n");
    expect(proves).toContain(`TXT asuid.${DOMAIN} → VERIFICATION-ID`);
    h.byHand.proved = true;
    expect(await step()).toMatchObject({ step: "created" });
    await h.merge();
    const waits = (await step({ allowDowntime: true })).next.join("\n");
    expect(waits).toContain(`CNAME ${DOMAIN} → ${address}`);
    expect(waits).toContain(`A ${DOMAIN} → 203.0.113.90`);

    h.byHand.moved = true;
    h.cli.approve = undefined;
    const bind = await run(h, { dnsSwitched: true });
    expect(bind).toMatchObject({ step: "switched", done: false });
    const hash = bind.pendingPlanHash;
    expect(hash).toBeDefined();
    const until = "error in the place of the app until this";
    expect(bind.next.join("\n")).toContain(until);
    const plan = h.handler.requests.findLast(({ planHash }) => planHash === hash);
    expect(plan?.details).toContain(until);
    const first = h.handler.requests.find(({ title }) => title.startsWith("Apply Azure"));
    expect(first?.details).not.toContain(until);
    h.cli.approve = hash;
    h.failApply.log = "Error: the domain has no CNAME yet";
    const error = await caught(run(h, { approvePlanHash: hash }));
    expect(error.message).toContain(`${DOMAIN} isn't bound to the app there`);
    expect(error.message).toContain("The app's old side is kept");
    // The apply's own way on, by the move's command.
    expect(error.hint).toContain("Fix the cause shown above");
    expect(error.hint).not.toContain("opscrew provision");
    h.failApply.log = undefined;
    expect(await step()).toMatchObject({ step: "switched", done: true });
    const { target } = await planOf(h);
    if (target.provider !== "azure") throw new Error("The app is on Azure.");
    expect(target.components.compute?.config.customDomain).toBe(true);
    expect(target.components.compute?.config.customDomainValidation).toBeUndefined();
  });

  it("says how to go on when the plan that binds the domain is declined", async () => {
    const h = await cloudHarness({ cloud: "azure", dns: "other" });
    h.byHand.proved = true;
    await run(h, { to: "azure" });
    await h.merge();
    h.byHand.moved = true;
    const { answer } = h.handler;
    h.handler.answer = (request) =>
      request.details?.includes("until this is applied") === true
        ? false
        : typeof answer === "function"
          ? answer(request)
          : (answer ?? true);
    const error = await caught(run(h));
    expect(error.message).toContain(`${DOMAIN} isn't bound to the app there`);
    expect(error.hint).toContain("Approve that plan");
    expect(error.hint).not.toContain("records");
  });

  it("goes back after the switch", async () => {
    const h = await cloudHarness({ cloud: "azure" });
    const before = visits(h);
    expect(await toSwitch(h, { to: "azure" })).toMatchObject({ step: "switched", done: true });
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(visits(h).sort()).toEqual([...before].sort());
    expect(old(h)).toMatchObject({ app: true, db: DATA });
    expect(h.infra.up).toBe(false);
  });
});

describe.skipIf(!findExecutable("git")).each(["aws", "azure", "gcp"] as const)(
  "the release command of an app that moves to %s (feature 104)",
  (cloud) => {
    /** What the new side's files say, the deploy workflow included. */
    async function rendered(h: CloudHarness): Promise<string> {
      const dir = join(h.root, `${h.plan.infra.dir}-moving`);
      const names = (await readdir(dir)).filter((name) => name.endsWith(".tf"));
      const files = [...names.map((name) => join(dir, name)), join(h.root, h.workflow)];
      return (await Promise.all(files.map((file) => readFile(file, "utf8")))).join("\n");
    }

    it("runs in the window's deploy; when it fails there, the old app starts again", async () => {
      const h = await cloudHarness({ cloud, release: true });
      const first = await run(h, { to: cloud });
      expect(first).toMatchObject({ step: "created", done: false });
      await h.merge();
      expect((await planOf(h)).app.releaseCommand).toBe(h.plan.app.releaseCommand);
      const files = await rendered(h);
      expect(files).toContain("Run the release command (app.releaseCommand)");
      expect(files).toMatch(/RELEASE_COMMAND: .*manage\.py.*migrate/);
      expect(everythingPrinted(h)).not.toContain("OpsCrew doesn't run");

      // The run fails once the app's data is there.
      const wait = h.github.waitForWorkflowRun;
      h.github.waitForWorkflowRun = (...input) => {
        h.deploys.conclusion = h.data.app === DATA ? "failure" : "success";
        return wait(...input);
      };
      const before = visits(h);
      const error = await caught(run(h));
      expect(error.message).toContain("The maintenance window failed");
      expect(error.message).toContain("Nothing was switched");
      expect(error).toMatchObject({ hint: expect.stringContaining("of the release command") });
      expect(old(h)).toMatchObject({ app: true, db: DATA });
      expect(visits(h)).toEqual(before);
      // The copy that the command may have changed is out again.
      expect(h.data.app).toBe("empty");
      const window = h.handler.requests.find(({ title }) => title.startsWith("Maintenance"));
      expect(window?.details).toContain("first runs the release command");

      h.github.waitForWorkflowRun = wait;
      h.deploys.conclusion = "success";
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(h.app.saw.at(-1)).toBe(DATA);
    });
  },
);
