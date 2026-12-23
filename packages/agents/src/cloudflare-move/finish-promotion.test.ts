/**
 * One app through all of it (057, 100, T10022): a database's promotion while its zone moves to
 * another Cloudflare account, the finish that waits for it, `opscrew provision` twice with the
 * merge between, and the finish again, which deploys the promoted app on the new account's values.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fakeCloudflareAccounts } from "@opscrew/connector-cloudflare/testing";
import { findExecutable, fingerprintSha256, OpsCrewError, tfstateFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact } from "@opscrew/plan-schema";
import { expect, it, vi } from "vitest";
import { movingWorld, pauseOf } from "../provision/__fixtures__/promotion";
import { originTlsSecret } from "../provision/origin-tls";
import { appEnvOf } from "../replica/__fixtures__/switch";
import { fakeClock } from "./connector.fakes";
import { FINISH_STEPS, finishMove } from "./finish";
import { FinishEngine } from "./finish-removal.fakes";
import { moveFolder } from "./paths";
import { ZONE } from "./session.fakes";
import { addressState, SERVER_ADDRESSES } from "./shadow.fakes";
import type { MoveServices } from "./types";

const HOST = `shop.${ZONE}`;
const RECORD = `module.dns.cloudflare_dns_record.this["${HOST}"]`;

function pem(text: string): string {
  return `-----BEGIN CERTIFICATE-----\n${Buffer.from(text).toString("base64")}\n-----END CERTIFICATE-----\n`;
}

/** The app's client certificate, and each account's origin certificate for it. */
const PULL = {
  ORIGIN_PULL_KEY: fakeSecret("private-key-pem", "client"),
  ORIGIN_PULL_CERT: pem("the app's client certificate"),
};
const OLD_ORIGIN = {
  ORIGIN_TLS_KEY: fakeSecret("private-key-pem", "old-origin"),
  ORIGIN_TLS_CERT: pem("the certificate issued in Old"),
};
const NEW_ORIGIN = {
  ORIGIN_TLS_KEY: fakeSecret("private-key-pem", "new-origin"),
  ORIGIN_TLS_CERT: pem("the certificate issued in New"),
};

/** The app's shared record in the zone `zoneId`, with the origin certificate `cert`. */
function sharedRecord(zoneId: string, cert: string): string {
  const expiresAt = "2041-10-16T23:53:00.000Z";
  return JSON.stringify({
    zoneId,
    hostnames: {},
    createdEntrypoints: [],
    tls: {
      origin: {
        id: "origin",
        hostnames: [HOST],
        expiresAt,
        sha256: fingerprintSha256(cert),
        superseded: [],
      },
      client: {
        id: "client",
        expiresAt,
        sha256: fingerprintSha256(PULL.ORIGIN_PULL_CERT),
        enabled: [HOST],
        retiring: [],
      },
    },
  });
}

it.skipIf(!findExecutable("git"))(
  "a promotion during the move is published, then the finish deploys the app on the new account",
  async () => {
    const tokens = {
      a: fakeSecret("cloudflare-token", "account-a"),
      b: fakeSecret("cloudflare-token", "account-b"),
    };
    const cloudflare = fakeCloudflareAccounts({
      accounts: [
        { name: "Old", token: tokens.a },
        { name: "New", token: tokens.b },
      ],
      zones: [
        { name: ZONE, account: "Old" },
        { name: ZONE, account: "New", status: "pending" },
      ],
    });
    const [old, fresh] = [cloudflare.zone(ZONE, "Old"), cloudflare.zone(ZONE, "New")];
    cloudflare.activate(fresh);
    // The switch is done: New's pieces and certificate wait in the move's folder.
    const w = await movingWorld({
      change: (plan) => ({
        ...plan,
        infra: { ...plan.infra, stateEncryption: false },
        ...(plan.cloudflareMove === undefined
          ? {}
          : {
              cloudflareMove: {
                ...plan.cloudflareMove,
                zone: ZONE,
                from: { accountId: old.accountId, zoneId: old.id },
                to: { accountId: fresh.accountId, zoneId: fresh.id },
              },
            }),
      }),
      generated: { originTls: { ...PULL, ...OLD_ORIGIN }, originTlsNext: NEW_ORIGIN },
      prepare: async ({ paths }) => {
        const write = async (file: string, text: string) => {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, text);
        };
        const state = tfstateFile(paths);
        await write(paths.files.cloudflareRecord, sharedRecord(old.id, OLD_ORIGIN.ORIGIN_TLS_CERT));
        await write(
          moveFolder(paths, "cloudflare.json"),
          sharedRecord(fresh.id, NEW_ORIGIN.ORIGIN_TLS_CERT),
        );
        await write(state, addressState([...SERVER_ADDRESSES, RECORD]));
        await write(moveFolder(paths, "tfstate", basename(state)), addressState([RECORD]));
      },
    });
    Object.assign(w.deps, { fetch: cloudflare.fetch, interactive: true });
    Object.assign(w.deps.env, {
      CLOUDFLARE_API_TOKEN: tokens.a,
      OPSCREW_NEW_CLOUDFLARE_API_TOKEN: tokens.b,
    });
    const { github } = w;
    github.secrets.set("OPSCREW_ORIGIN_TLS", originTlsSecret(OLD_ORIGIN));
    const oldEnv = github.secrets.get("OPSCREW_APP_ENV");
    /** What each deploy the finish waited for wrote on the server. */
    const deployed: { env?: string; origin?: string }[] = [];
    Object.assign(github, {
      deleteBranch: async () => "absent",
      waitForWorkflowRun: async (_owner: string, _repo: string, run: { runId: number }) => {
        deployed.push({
          env: github.secrets.get("OPSCREW_APP_ENV"),
          origin: github.secrets.get("OPSCREW_ORIGIN_TLS"),
        });
        return { id: run.runId, conclusion: "success", htmlUrl: "https://github.com/run" };
      },
    });
    const engine = new FinishEngine();
    // Everything of the finish but Cloudflare's own certificates and the removal of Old's pieces.
    const steps = {
      ...FINISH_STEPS,
      planBShared: vi.fn<typeof FINISH_STEPS.planBShared>(async () => undefined),
      removeA: vi.fn<typeof FINISH_STEPS.removeA>(async () => undefined),
      endFinish: vi.fn<typeof FINISH_STEPS.endFinish>(async () => ({
        step: "finished",
        done: true,
        next: [],
      })),
    };
    const services = {
      ...w.phaseServices,
      ...fakeClock(),
      engine: async () => engine,
    } as unknown as MoveServices;
    const finish = () => finishMove(w.deps, { services }, steps);

    const promoted = await w.promote();
    // The finish needs a deploy, and the branch still has the database on its lost server.
    const waits = await finish().catch((error: unknown) => error);
    expect(waits).toBeInstanceOf(OpsCrewError);
    expect((waits as OpsCrewError).message).toContain("for a database's promotion");
    expect((waits as OpsCrewError).hint).toContain("opscrew provision");
    expect(w.handler.requests).toEqual([]);
    expect(github.dispatches).toEqual([]);
    expect(github.secrets.get("OPSCREW_APP_ENV")).toBe(oldEnv);
    expect(github.secrets.get("OPSCREW_ORIGIN_TLS")).toBe(originTlsSecret(OLD_ORIGIN));

    expect((await w.provision()).promotion).toMatchObject({ resumed: false });
    await w.merge();
    expect((await w.provision()).promotion).toEqual({ resumed: true });
    expect(pauseOf(w)).toBeUndefined();
    expect(github.dispatches).toHaveLength(1);

    w.handler.requests.length = 0;
    expect(await finish()).toMatchObject({ step: "finished", done: true });
    expect(w.handler.requests.map((request) => request.kind)).toEqual(["github-secrets"]);
    expect(github.dispatches.slice(1)).toEqual([
      { workflowFile: "opscrew-deploy.yml", ref: "main" },
    ]);
    // The one deploy had the new primary's address and New's certificate.
    expect(deployed).toEqual([
      { env: appEnvOf(promoted, w.services), origin: originTlsSecret(NEW_ORIGIN) },
    ]);
    expect(deployed[0]?.env).not.toBe(oldEnv);
    // The plan keeps the promotion, and the app is New's.
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(plan.deployment.replicas).toEqual(promoted.deployment.replicas);
    expect(plan.cloudflareMove?.step).toBe("adopted");
    const tfvars = await readFile(join(w.root, plan.infra.dir, "terraform.tfvars.json"), "utf8");
    expect(tfvars).toContain(fresh.id);
    expect(steps.removeA).toHaveBeenCalledTimes(1);
  },
);
