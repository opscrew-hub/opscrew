/**
 * The finish's step 1 (plan 7.1): what the app reads that names the account it runs on, pointed at
 * the account the move goes to. On a server, the deploy secrets that hold such values (the origin
 * certificate, the app's settings with its bucket's endpoint and key, the off-server copies'
 * settings) take B's in one `github-secrets` approval, or in a host plan for an app that keeps them
 * on its own server (`server-store.ts`), then one deploy starts the app on them. In the user's
 * Portainer, one stack plan with B's values, approved by its hash. A site, GitHub Pages and a hosting
 * account read nothing of the kind. Each change is kept by its hash
 * (`cloudflare-move/finish-point.json`, no value in it), so a run after it changes nothing again.
 */

import type { ApprovalRecord } from "@opscrew/contracts";
import {
  canonicalJson,
  OpsCrewError,
  replaceNames,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import {
  appDir,
  DEPLOY_SECRETS,
  OFFSITE_ENV_SECRET,
  type ProviderBucket,
  providerBucket,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  backupsBucketOf,
  type DeployPlan,
  isHostingTarget,
  isServerlessProvider,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { onWorkflowBranch } from "../environments/branches";
import { moveShell } from "../move/shells";
import { runningInputs } from "../promote/running";
import { originTlsSecret } from "../provision/origin-tls";
import {
  type PlannedStacks,
  type PortainerStacksSetup,
  portainerStacksFor,
} from "../provision/portainer-flow";
import { recordedEdge } from "../provision/render";
import { deploySecretPlace, placeText } from "../provision/secrets";
import { offsiteEnvFile, offsiteValues } from "../provision/storage";
import type { ProvisionServices } from "../provision/types";
import { runDeployWorkflow } from "../retarget/site-steps";
import { type AppValues, withAppEnv } from "../rotate/app-values";
import { sealingRecipients } from "../secrets/recipients";
import { r2Endpoint, readValidJson, requestApproval, type StorageLogin } from "../shared";
import {
  appEnvText,
  dotenvLine,
  parseDotenv,
  readServerEncryptedEnvNames,
  registerAppValues,
  requireDeployedEncryptedNames,
  storageLoginValue,
  stripEncryptedEnvText,
} from "../shared/app-env";
import { reasonOf } from "../shared/errors";
import { readEncryptedEnvNames } from "../shared/values-file";
import { readAppValues, recordAppEnvText } from "../values/record";
import { bucketKey, lastBackupsCopy, moveBuckets, type PointAtB } from "./buckets";
import { serverWords } from "./connector";
import { SEALED, type StoredSecret, secretPlace, storeSecrets } from "./deploy-secrets";
import { moveFolder } from "./paths";
import { readAppProgress } from "./progress";
import { requireNoPromotion } from "./promotion";
import { requireStoreOnA, storeWriteForB } from "./server-store";
import { accountWords, appWords, bug, environmentDeps, lostWay, MOVE_PHASE } from "./texts";
import type { MoveEnvironment, MoveSession, MoveSide, StepStop } from "./types";

/** Step 1 for one environment, towards B, with what is known of it before it runs. */
export interface PointingAtB extends PointAtB {
  /** True when this side's change was applied and deployed already: nothing is left to do. */
  done: boolean;
  /**
   * True when the app already reads B's bucket (its server's settings, or its stack's values, are
   * B's): a run never takes it back to A's bucket then, only forward.
   */
  pointing: boolean;
  /**
   * The hash of the approval {@link PointingAtB.approve} asks (a script's `--approve <hash>`), and
   * what that approval shows; absent when nothing is asked (B's values written already). The hash of a
   * host plan is known to a script alone: a terminal plans it when it asks.
   */
  asks?: { hash: string; details?: string };
  /**
   * Asks the approval of {@link PointingAtB.asks}, before the window stops anything: B's values
   * are written only under it, and only while they still have its hash.
   */
  approve(): Promise<void>;
}

/** Step 1 with nothing left to do (`pointing`: the app reads B's bucket already). */
function nothingLeft(pointing: boolean): PointingAtB {
  const nothing = async () => {};
  return { done: true, pointing, approve: nothing, secrets: nothing, deploy: nothing };
}

/**
 * What the record of the last change applied holds: its hash, whether it was deployed, and whether
 * the snapshots' copies were copied once more after that deploy.
 */
const AppliedSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  deployed: z.literal(true).optional(),
  copied: z.literal(true).optional(),
});
type Applied = z.infer<typeof AppliedSchema>;

function appliedFile(environment: MoveEnvironment): string {
  return moveFolder(environment.paths, "finish-point.json");
}

function readApplied(environment: MoveEnvironment): Promise<Applied | undefined> {
  return readValidJson(appliedFile(environment), AppliedSchema);
}

async function writeApplied(environment: MoveEnvironment, applied: Applied): Promise<void> {
  await writeFileAtomic(appliedFile(environment), `${JSON.stringify(applied)}\n`);
}

/** Step 1's values were to be written without their approval: OpsCrew's bug. */
function unapproved(): OpsCrewError {
  return bug(
    "OpsCrew was about to write the new account's values without their approval, so it wrote none.",
  );
}

/**
 * True once the app of `environment` may have used B's bucket: its deploy on B's values ran, or its
 * window got that far. For a server that is given up, whose settings can't be read.
 */
export async function pointedBefore(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<boolean> {
  if ((await readApplied(environment))?.deployed === true) return true;
  const { window } = await readAppProgress(environmentDeps(session, environment).paths);
  return window?.environment === environment.environment && window.pointingAt !== undefined;
}

/** The kind of place the app runs: a server, the user's Portainer, or none of its own. */
function runsOn(plan: DeployPlan): "server" | "portainer" | "none" {
  if (plan.target.provider === "portainer") return "portainer";
  if (isServerlessProvider(plan.target.provider) || isHostingTarget(plan.target)) return "none";
  return "server";
}

/**
 * The login of the environment's R2 bucket `root` (the app's, or the snapshots' copies') on
 * `side`: its key in that account with that account's S3 endpoint; `undefined` without that bucket
 * on R2. Registered with the redactor; never logged.
 */
async function bucketLogin(
  session: MoveSession,
  environment: MoveEnvironment,
  root: "storage" | "backups",
  side: MoveSide,
): Promise<StorageLogin | undefined> {
  const bucket = moveBuckets(environment.plan).find((one) => one.root === root);
  if (bucket === undefined) return undefined;
  const key = await bucketKey(session, environment, bucket, side);
  return { ...key, endpoint: r2Endpoint(session.accounts[side].accountId) };
}

/**
 * The app's bucket variables among `names` that name the account (its keys and endpoint), each
 * with A's value (`old`) and B's (`new`); its bucket's name and region stay.
 */
function storagePairs(
  names: readonly string[],
  storage: ProviderBucket,
  a: StorageLogin,
  b: StorageLogin,
): AppValues {
  const pairs: AppValues = {};
  for (const name of names) {
    const old = storageLoginValue(name, storage, a);
    if (old === undefined) continue;
    pairs[name] = { old, new: storageLoginValue(name, storage, b) ?? "" };
  }
  return pairs;
}

/**
 * The app's settings on its server (`app.env` in the app's folder, as the last deploy wrote it),
 * read over SSH as `deploy`; `undefined` when no `app.env` exists there yet (the server was
 * provisioned before its first deploy ran). Never shown; the server's address is never said.
 */
async function serverAppEnv(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<{ text: string; encryptedNames: ReadonlySet<string> | undefined } | undefined> {
  const deps = environmentDeps(session, environment);
  const { plan } = environment;
  const words = serverWords(plan);
  const { remote } = await moveShell(deps, plan, session.services, APP_SERVER);
  const failed = (said: string) =>
    new OpsCrewError(
      "COMMAND_FAILED",
      replaceNames(
        deps.redactor.redact(`OpsCrew could not read the app's settings on ${words}: ${said}.`),
        [remote.host],
        words,
      ),
      {
        hint: `Check that ${words} is on and reachable (\`opscrew status\`), then run \`${session.command}\` again. ${lostWay(session.command)}`,
      },
    );
  let result: Awaited<ReturnType<typeof remote.run>>;
  try {
    result = await remote.run(`cat ${appDir(plan)}/app.env`, { timeoutMs: 60_000 });
  } catch (error) {
    throw failed(reasonOf(error));
  }
  if (result.exitCode !== 0) {
    const missing =
      result.exitCode === 1 &&
      result.stderr.includes(`${appDir(plan)}/app.env`) &&
      /no such file or directory/i.test(result.stderr);
    if (missing) {
      // Confirm no container of this app is running before treating the server as not yet deployed.
      const running = await remote
        .run(`docker ps -q --filter label=com.docker.compose.project=${plan.app.name}`, {
          timeoutMs: 30_000,
        })
        .catch(() => undefined);
      if (running !== undefined && running.exitCode === 0 && running.stdout.trim() === "") {
        return undefined;
      }
    }
    throw failed(result.stderr.trim() || `exit code ${result.exitCode}`);
  }
  registerAppValues(deps, plan, parseDotenv(result.stdout));
  const stopped =
    "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.";
  // `provision` is refused during the move, so the deploy's workflow stays as it was: a deploy would
  // leave the names as they are.
  const held = "the Cloudflare move is finished or aborted";
  const encryptedNames = await readServerEncryptedEnvNames(remote, plan, stopped, held);
  requireDeployedEncryptedNames(
    plan,
    await readEncryptedEnvNames(deps, plan, stopped),
    { names: encryptedNames, appEnv: result.stdout },
    stopped,
  );
  return { text: result.stdout, encryptedNames };
}

/**
 * Reconstructs `OPSCREW_APP_ENV` from OpsCrew's local recorded app values (`app_values.json`) with
 * `login`'s bucket settings when no deploy has written `/srv/apps/<app>/app.env` on the server
 * yet; `undefined` when this computer has no recorded values either.
 */
async function recordedAppEnvForSide(
  deps: PhaseDeps,
  plan: DeployPlan,
  storage: ProviderBucket,
  login: StorageLogin,
): Promise<string | undefined> {
  const recorded = await readAppValues(deps);
  if (recorded === undefined || Object.keys(recorded.app).length === 0) return undefined;
  const values: Record<string, string> = { ...recorded.app };
  const names = new Set([
    ...Object.keys(values),
    ...plan.app.env.filter((v) => v.source === "derived").map((v) => v.name),
  ]);
  for (const name of names) {
    const next = storageLoginValue(name, storage, login);
    if (next !== undefined) values[name] = next;
  }
  registerAppValues(deps, plan, new Map(Object.entries(values)));
  return appEnvText(values);
}

/**
 * The deploy secrets `side`'s values take on a server, whether its `app.env` holds that side's
 * bucket settings already, and whether `/srv/apps/<app>/app.env` does not exist on the server yet
 * (no deploy has run there). A server that is given up counts as one without it: the app's values
 * come from this computer's record. So do those of an app that keeps its secrets on its server: one set
 * after the last deploy is in the record, and not in `app.env` yet.
 */
async function serverSecrets(
  session: MoveSession,
  environment: MoveEnvironment,
  side: MoveSide,
): Promise<{ set: StoredSecret[]; onSide: boolean; serverMissingAppEnv: boolean }> {
  const deps = environmentDeps(session, environment);
  const { plan } = environment;
  const place = (name: string, value: string): StoredSecret => ({
    ...deploySecretPlace(plan, name),
    value,
  });
  const set: StoredSecret[] = [];
  if (side === "b") {
    const { edge, values } = await recordedEdge(deps, plan);
    if (edge.originTls !== undefined) {
      const value = originTlsSecret(values);
      deps.redactor.addLiteral(value, "origin-tls");
      set.push(place(DEPLOY_SECRETS.originTls, value));
    }
  }
  const backups = await bucketLogin(session, environment, "backups", side);
  if (backups !== undefined) {
    const recipient = (await sealingRecipients(deps))?.[0];
    if (recipient === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${appWords(environment)}'s off-server copies are encrypted to the age key of its recovery copy, and this computer knows none. Nothing was changed.`,
        {
          hint: `Run \`${session.command}\` on the computer that set the app up, or bring its recovery copy here (\`opscrew secrets restore\`).`,
        },
      );
    }
    const values = offsiteValues(plan, {
      login: backups,
      recipient,
      cloudflare: { accountId: session.accounts[side].accountId },
    });
    const value = offsiteEnvFile(values);
    deps.redactor.addLiteral(value, "offsite-env");
    set.push(place(OFFSITE_ENV_SECRET, value));
  }
  let onSide = false;
  let serverMissingAppEnv = false;
  const a = await bucketLogin(session, environment, "storage", "a");
  const b = await bucketLogin(session, environment, "storage", "b");
  const storage = providerBucket(plan);
  if (storage !== undefined && a !== undefined && b !== undefined) {
    const serverRead =
      environment.lost === true ? undefined : await serverAppEnv(session, environment);
    const text = serverRead?.text;
    const fromRecord = secretsOnServer(plan);
    serverMissingAppEnv = text === undefined;
    if (text === undefined || fromRecord) {
      const reconstructed = await recordedAppEnvForSide(deps, plan, storage, side === "a" ? a : b);
      if (reconstructed === undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `${text === undefined ? `No ${appDir(plan)}/app.env exists on ${serverWords(plan)} yet, and this` : "This"} computer has no recorded app values (app_values.json), so OpsCrew cannot update ${DEPLOY_SECRETS.appEnv} to point at ${accountWords(session.accounts[side])}'s R2 bucket. Nothing was changed.`,
          {
            hint: `Restore the recovery copy (\`opscrew secrets restore\`) or run \`opscrew provision\` on this computer first so OpsCrew can update ${DEPLOY_SECRETS.appEnv}, then run \`${session.command}\` again.`,
          },
        );
      }
      set.push(
        place(
          DEPLOY_SECRETS.appEnv,
          fromRecord && environment.lost !== true
            ? await stripEncryptedEnvText(
                deps,
                plan,
                reconstructed,
                "OpsCrew stopped before it changed the app's deploy secrets, so decrypted values are not stored with them.",
                serverRead?.encryptedNames,
              )
            : reconstructed,
        ),
      );
    }
    if (text !== undefined) {
      const lines = text.split(/\r?\n/);
      const pairs = storagePairs([...parseDotenv(text).keys()], storage, a, b);
      const to = side === "a" ? "old" : "new";
      // Each of its bucket's variables on the server already holds this side's value.
      onSide =
        Object.keys(pairs).length > 0 &&
        Object.entries(pairs).every(([name, pair]) => lines.includes(dotenvLine(name, pair[to])));
      if (!fromRecord) {
        const nextAppEnv = await stripEncryptedEnvText(
          deps,
          plan,
          withAppEnv(text, pairs, to),
          "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
          serverRead?.encryptedNames,
        );
        set.push(place(DEPLOY_SECRETS.appEnv, nextAppEnv));
      }
    }
  }
  return { set, onSide, serverMissingAppEnv };
}

/** The hash of a change of the deploy secrets: their places and their values' digests. */
function changeHash(
  session: MoveSession,
  environment: MoveEnvironment,
  set: readonly StoredSecret[],
) {
  const { owner, repo } = session.github;
  return sha256Hex(
    canonicalJson({
      action: "window",
      environment: environment.environment,
      repository: `${owner}/${repo}`,
      set: set.map((stored) => ({ ...secretPlace(stored), sha256: sha256Hex(stored.value) })),
    }),
  );
}

/**
 * Runs the environment's deploy workflow on its branch and waits for it to succeed: it writes the
 * deploy secrets on the server and starts the app on them.
 * @throws OpsCrewError when it could not run or did not succeed.
 */
async function runDeploy(
  session: MoveSession,
  environment: MoveEnvironment,
  inputs: Record<string, string>,
): Promise<void> {
  const { command } = session;
  await requireNoPromotion(session, environment, true);
  const github = { ...session.github, api: session.githubApi };
  await runDeployWorkflow(
    environmentDeps(session, environment),
    github,
    onWorkflowBranch(environment.plan, session.github.defaultBranch),
    MOVE_PHASE,
    {
      purpose: `so ${appWords(environment)} runs on its settings for ${accountWords(session.accounts.b)}`,
      failedHint: `Check the workflow in your repository's Actions tab, then run \`${command}\` again.`,
      unsuccessfulHint: `Open the run to see what failed and push a fix, then run \`${command}\` again.`,
      environment: environment.environment,
    },
    inputs,
  );
}

/**
 * The inputs of step 1's deploy: none for an environment that follows a branch, which builds it;
 * the image its server runs for one that takes only promotions, read before anything is asked or
 * stored.
 */
function deployInputs(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<Record<string, string>> {
  const { plan } = environment;
  const { owner, repo } = session.github;
  return runningInputs(
    environmentDeps(session, environment),
    plan,
    { api: session.githubApi, owner, repo },
    session.services,
    { server: serverWords(plan), unchanged: "Nothing was changed.", again: session.command },
  );
}

/** Step 1 on a server: B's deploy secrets in one approval, then one deploy. */
async function serverPointAtB(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<PointingAtB> {
  const deps = environmentDeps(session, environment);
  const { set, onSide, serverMissingAppEnv } = await serverSecrets(session, environment, "b");
  if (set.length === 0) return nothingLeft(false);
  const hash = changeHash(session, environment, set);
  const applied = await readApplied(environment);
  // A deploy that ran before doesn't count while the server's settings name A's bucket: a restore of
  // the server since then put them back.
  const restored =
    moveBuckets(environment.plan).some((bucket) => bucket.root === "storage") &&
    !onSide &&
    !serverMissingAppEnv;
  const settled = (now: Applied | undefined) =>
    now?.sha256 === hash && now.deployed === true && !restored;
  const lost = environment.lost === true;
  // The app's own server keeps its secrets. Without it nothing is written anywhere but in this
  // computer's record, from which `opscrew retarget --server-lost` writes them on the new server.
  const keptThere = secretsOnServer(environment.plan);
  const store =
    keptThere && !lost
      ? await storeWriteForB(
          session,
          environment,
          Object.fromEntries(set.map((stored) => [stored.name, stored.value])),
        )
      : undefined;
  /** What is asked at GitHub: nothing once it was stored, or for secrets that are never there. */
  const asksGitHub = (now: Applied | undefined) => !keptThere && now?.sha256 !== hash;
  const stored =
    keptThere && lost
      ? `This computer's record of ${environment.environment} has the deploy secrets' values for ${accountWords(session.accounts.b)}, for the new server.`
      : `The deploy secrets of ${environment.environment} hold their values for ${accountWords(session.accounts.b)}.`;
  const done = settled(applied) && store?.asks === undefined;
  // No deploy runs when none ever ran on the server.
  const inputs =
    done || lost || serverMissingAppEnv ? {} : await deployInputs(session, environment);
  const name = environment.environment;
  const title = `Give the deploy secrets of ${name} their values for ${accountWords(session.accounts.b)}`;
  const details = [
    lost
      ? `These deploy secrets name the account the app runs on; they take their values for ${accountWords(session.accounts.b)}. Nothing is deployed, as ${serverWords(environment.plan)} is given up; the app starts on them on its new server:`
      : serverMissingAppEnv
        ? `These deploy secrets name the account the app runs on; they take their values for ${accountWords(session.accounts.b)} (no ${appDir(environment.plan)}/app.env exists on ${serverWords(environment.plan)} yet, so the upcoming first deploy will write them on the server):`
        : `These deploy secrets name the account the app runs on; they take their values for ${accountWords(session.accounts.b)}, and the deploy that follows writes them on the server and starts the app on them:`,
    ...set.map((stored) => `  ${placeText(stored)}`),
    SEALED,
  ].join("\n");
  let approved = false;
  return {
    done,
    // When no deploy has ever run on the server yet, there is no running app to stop for a window.
    // Once one ran on B's values, B's bucket is the newer one, whatever a restore put back.
    pointing: lost || onSide || serverMissingAppEnv || applied?.deployed === true,
    ...(store?.asks === undefined ? {} : { asks: store.asks }),
    ...(asksGitHub(applied) ? { asks: { hash, details: `${title}\n${details}` } } : {}),
    approve: async () => {
      if (store?.asks === undefined && !asksGitHub(await readApplied(environment))) return;
      await requireNoPromotion(session, environment);
      if (store !== undefined) return store.approve();
      await requestApproval(deps, {
        kind: "github-secrets",
        title,
        details,
        hash,
        refused: {
          plan: "change of the deploy's GitHub secrets",
          unchanged: "No GitHub secret was changed.",
          again: session.command,
        },
      });
      approved = true;
    },
    secrets: async () => {
      if (store?.asks === undefined && (await readApplied(environment))?.sha256 === hash) {
        deps.reporter.info(stored);
        return;
      }
      if (!keptThere && !approved) throw unapproved();
      // Read again: what is written must be what was approved.
      const now = await serverSecrets(session, environment, "b");
      if (changeHash(session, environment, now.set) !== hash) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `What the deploy secrets of ${name} would hold for ${accountWords(session.accounts.b)} changed since you approved it, so OpsCrew wrote none of them.`,
          { hint: `Run \`${session.command}\` again to see the change and approve it.` },
        );
      }
      await store?.write();
      if (!keptThere) await storeSecrets(session, environment, now.set);
      await recordStoredAppEnv(session, environment, now.set);
      await writeApplied(environment, { sha256: hash });
      deps.reporter.success(stored);
    },
    deploy: async () => {
      if (settled(await readApplied(environment))) return;
      if (lost) {
        await writeApplied(environment, { sha256: hash, deployed: true });
        return;
      }
      if (serverMissingAppEnv) {
        deps.reporter.info(
          `No ${appDir(environment.plan)}/app.env exists on ${serverWords(environment.plan)} yet (no deploy has run there), so OpsCrew skipped triggering a deploy; your first deploy will write the new account's settings.`,
        );
        await writeApplied(environment, { sha256: hash, deployed: true });
        return;
      }
      await runDeploy(session, environment, inputs);
      await writeApplied(environment, { sha256: hash, deployed: true });
    },
  };
}

/**
 * The provision services the app's stacks in Portainer are planned with: the move's, with B's
 * client standing for Cloudflare, so an R2 bucket's endpoint is B's.
 */
function provisionServices(session: MoveSession): ProvisionServices {
  const { engine, remote, docker, own, portainer, askStorageKey, askEnv, askEnvBatch, sleep, now } =
    session.services;
  return {
    ...(engine === undefined ? {} : { engine }),
    ...(remote === undefined ? {} : { remote }),
    ...(docker === undefined ? {} : { docker }),
    ...(own === undefined ? {} : { own }),
    ...(portainer === undefined ? {} : { portainer }),
    ...(askStorageKey === undefined ? {} : { askStorageKey }),
    ...(askEnv === undefined ? {} : { askEnv }),
    ...(askEnvBatch === undefined ? {} : { askEnvBatch }),
    ...(sleep === undefined ? {} : { sleep }),
    ...(now === undefined ? {} : { now }),
    github: session.githubApi,
    cloudflare: session.accounts.b.client,
  };
}

/**
 * The app's stacks in the user's Portainer with B's values (`portainerStacksFor` with B's client
 * and B's bucket keys): the stack Caddy's origin certificate as the environment's record has it
 * (B's once the finish took it), and the app's bucket and the off-server copies' with B's keys and
 * endpoint. The tunnels' tokens are the state's. The finish's step 1 and its connector's restart
 * plan the stacks with it.
 */
export async function stacksForB(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<PortainerStacksSetup> {
  const storage = await bucketLogin(session, environment, "storage", "b");
  const offsite = await bucketLogin(session, environment, "backups", "b");
  return portainerStacksFor(
    environmentDeps(session, environment),
    environment.plan,
    provisionServices(session),
    {
      phase: MOVE_PHASE,
      command: session.command,
      keys: {
        ...(storage === undefined ? {} : { storage }),
        ...(offsite === undefined ? {} : { offsite }),
      },
    },
  );
}

/**
 * Step 1 in the user's Portainer: one stack plan with B's values, approved by its hash, and kept
 * once applied: a run after it plans nothing again (the connector's restart gives the stacks B's
 * tunnel tokens afterwards, which a plan from the state's outputs would take back).
 */
async function portainerPointAtB(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<PointingAtB> {
  const deps = environmentDeps(session, environment);
  if ((await readApplied(environment))?.deployed === true) return nothingLeft(true);
  const setup = await stacksForB(session, environment);
  const planned: PlannedStacks = await setup.stacks.plan(setup.outputs);
  if (planned.changes === 0) return nothingLeft(true);
  const { hash } = planned;
  let approved: ApprovalRecord | undefined;
  return {
    done: false,
    pointing: false,
    // The stack plan was shown as it was made.
    asks: { hash },
    approve: async () => {
      const approval = await requestApproval(deps, {
        kind: "stack-apply",
        title: `Give the app's stacks in your Portainer their values for ${accountWords(session.accounts.b)}`,
        details: planned.details,
        hash,
        refused: {
          plan: "stack plan",
          unchanged: "Nothing in Portainer was changed.",
          again: session.command,
        },
      });
      await deps.approvals.assertApprovedStackPlan(hash);
      approved = approval;
    },
    // Nothing is written before the stack plan's apply, which sends the values it was approved by.
    secrets: async () => {
      if (approved === undefined) throw unapproved();
    },
    deploy: async () => {
      if (approved === undefined) throw unapproved();
      await setup.stacks.apply(planned, approved);
      await writeApplied(environment, { sha256: hash, deployed: true });
    },
  };
}

/** Step 1 without the user's Portainer, which is given up: only its record, as no stack is left. */
async function lostPortainerPoint(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<PointingAtB> {
  if ((await readApplied(environment))?.deployed === true) return nothingLeft(true);
  return {
    ...nothingLeft(true),
    done: false,
    deploy: () =>
      writeApplied(environment, {
        sha256: changeHash(session, environment, []),
        deployed: true,
      }),
  };
}

/**
 * The finish's step 1 for `environment`, towards B (plan 7.1): on a server B's deploy secrets and
 * the deploy, in the user's Portainer B's stack plan, else nothing. Reads what is there first, so
 * a change applied already is not asked for again and a deploy done already does not run again.
 */
export async function pointAtB(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<PointingAtB> {
  const where = runsOn(environment.plan);
  if (where === "portainer" && environment.lost === true)
    return lostPortainerPoint(session, environment);
  if (where === "server") return serverPointAtB(session, environment);
  if (where === "portainer") return portainerPointAtB(session, environment);
  return nothingLeft(false);
}

/**
 * Step 1 undone before the app's settings pointed at B (the window's rollback, under the window's
 * approval): on a server, the bucket settings among the deploy secrets take A's values again,
 * unless they are recorded as A's (a write of B's may have stopped part-way); B's origin
 * certificate stays (A's edge no longer serves the zone). No deploy: none ran on B's values, and
 * the server's files are still A's. An app that keeps its secrets on its server has nothing to undo:
 * B's were not written there, which is checked. Nothing in Portainer, whose stack gets B's values
 * only after that point.
 */
export async function backToA(session: MoveSession, environment: MoveEnvironment): Promise<void> {
  if (runsOn(environment.plan) !== "server") return;
  if (secretsOnServer(environment.plan)) return requireStoreOnA(session, environment);
  const { set } = await serverSecrets(session, environment, "a");
  const hash = changeHash(session, environment, set);
  if (set.length === 0 || (await readApplied(environment))?.sha256 === hash) return;
  await storeSecrets(session, environment, set);
  await recordStoredAppEnv(session, environment, set);
  await writeApplied(environment, { sha256: hash });
}

/** The app's settings among `set`, when it holds them, into OpsCrew's record of its values (048). */
async function recordStoredAppEnv(
  session: MoveSession,
  environment: MoveEnvironment,
  set: readonly StoredSecret[],
): Promise<void> {
  const { name } = deploySecretPlace(environment.plan, DEPLOY_SECRETS.appEnv);
  const appEnv = set.find((stored) => stored.name === name)?.value;
  if (appEnv !== undefined)
    await recordAppEnvText(environmentDeps(session, environment), environment.plan, appEnv);
}

/**
 * The finish's last copy of the snapshots' copies (plan 7.3, `lastBackupsCopy`), once step 1's
 * deploy pointed the server's copies at B's bucket: what A's bucket gained until then goes to B's.
 * Kept with step 1's record, so a run after it neither copies nor asks again. Nothing without that
 * bucket on R2.
 */
export async function lastCopyOnce(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<StepStop | undefined> {
  if (backupsBucketOf(environment.plan)?.provider !== "r2") return undefined;
  if ((await readApplied(environment))?.copied === true) return undefined;
  const stop = await lastBackupsCopy(session, environment);
  if (stop !== undefined) return stop;
  const applied = await readApplied(environment);
  if (applied !== undefined) await writeApplied(environment, { ...applied, copied: true });
  return undefined;
}
