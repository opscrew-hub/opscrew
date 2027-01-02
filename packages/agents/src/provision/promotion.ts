/**
 * A database's promotion (057) made while the app's zone moves to another Cloudflare account
 * (T10022). Provision waits for that move and the move's next step needs a deploy, which the
 * promotion paused: so `opscrew provision` then publishes the promotion and nothing else. In this
 * order: the promoted plan and the files that follow from it go to the deploys' branch after their
 * approval; the deploy secrets that held the old primary's address take the new one's after a
 * `github-secrets` approval bound to their hash; once the branch holds those files, the deploys run
 * again. It calls neither Cloudflare nor a server provider, and each step reads what is done, so a
 * run after a stop goes on from there.
 */
import type { GitClient } from "@opscrew/connector-github";
import {
  canonicalJson,
  isUserFacingError,
  listText,
  OpsCrewError,
  replaceNames,
  sha256Hex,
  toPosixRelative,
} from "@opscrew/core";
import {
  appDir,
  checkEnvironmentKey,
  copyServerEnvSecrets,
  DEPLOY_PAUSED_VARIABLE,
  DEPLOY_SECRETS,
  isBuildValue,
  pipelineSets,
  previousValueVariables,
  providerBucket,
  RELEASE_DB_ENV,
  type RenderedFile,
  renderCompose,
  renderRuntimeFiles,
  renderServerCompose,
  renderWorkflowFiles,
  WORKER_DB_ENV,
} from "@opscrew/iac-templates";
import { APP_SERVER, type CloudflareMove, type DeployPlan, onGitHub } from "@opscrew/plan-schema";
import { moveFolder, recordedHash, recordHash } from "../cloudflare-move/paths";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { moveShell } from "../move/shells";
import type { BranchFacts } from "../pull-request/facts";
import type { Proposal } from "../pull-request/proposal";
import { primaryServer } from "../replica/bootstrap";
import { PROMOTE_COMMAND } from "../replica/commands";
import {
  createdSwitch,
  keptServiceSecrets,
  serverSwitches,
  withEnvChanges,
} from "../replica/env-switches";
import { type PromotePause, pauseByHand } from "../replica/left-over";
import { promotionOnBranch, promotionRecorded } from "../replica/stay-paused";
import { assertValuesCurrent } from "../rotate/record";
import { planFile, planWhere } from "../runners/words";
import {
  approveAndWriteRenderedFiles,
  diffRenderedFiles,
  prepareRenderedFile,
  readValidJson,
  requestApproval,
  requireGitRepo,
  sameRenderedCopy,
  serverWords,
} from "../shared";
import {
  appEnvText,
  copyServerAppEnv,
  readAppEnvText,
  readServerEncryptedEnvNames,
  registerAppValues,
  serviceFilledNames,
  storageVariableKind,
} from "../shared/app-env";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { deployPauseOf, type PauseLookup, readableDeployPause } from "../shared/deploy-pause";
import { reasonOf } from "../shared/errors";
import { readEncryptedEnvNames } from "../shared/values-file";
import { linksServer, STORAGE_SERVER_NAMES } from "../storage-server/values";
import { readAppValues, recordAppEnvText } from "../values/record";
import { type GitHubSetup, setupGitHub } from "./credentials";
import { cloudflareMoveNext } from "./guard";
import { droppedRuntime } from "./offered-runtime";
import {
  branchProposal,
  chooseDeployBranch,
  commitAndPropose,
  type PublishResult,
  requireDeployCheckout,
} from "./publish";
import { recordedRenderContext } from "./render";
import {
  copyEnvSecrets,
  deploySecretPlace,
  placeText,
  releaseDbEnvFile,
  type SecretPlace,
  setSecretAt,
  workerDbEnvFile,
} from "./secrets";
import { resumePromotedDeploys } from "./steps";
import type { ProvisionOptions, ProvisionResult, ProvisionServices } from "./types";

/** What the pull request and the messages call the files. */
const FILES = "the promotion's files";

/**
 * The refusal of a plan that doesn't record the promotion the deploys are paused for (one that
 * stopped part way, or another computer's checkout from before it): its files would point the app
 * back at the old primary. `rerun` is the command that goes on, `flags` its environment's, `defaultBranch` the
 * repository's.
 */
export function promotionNotRecorded(
  plan: DeployPlan,
  pause: PromotePause,
  o: { rerun: string; flags: string; defaultBranch: string },
): OpsCrewError {
  const { db, since } = pause;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The deploys of ${checkEnvironmentKey(plan)} are paused since ${since} for a database's promotion, and this computer's ${planFile(plan)} does not record it (no deployment.replicas entry fenced since then): its files would point the app back at the old primary. Nothing was changed.`,
    {
      hint: `If the promotion stopped part way, run \`${PROMOTE_COMMAND}${db === undefined ? "" : ` ${db}`}${o.flags}\` to finish ${db === undefined ? "it" : "or end it (it says why when it can't end it)"}. If it finished, on this computer or another, pull the latest ${planFile(plan)} (\`git pull\`), then run \`${o.rerun}\` again.${db === undefined ? ` The pause doesn't name its database (OpsCrew 0.2.17 or earlier wrote it), so OpsCrew can't end it without a promotion: if none is under way or finished, and ${workflowBranch(plan, o.defaultBranch)} holds this computer's files, remove ${pauseByHand(plan)}.` : ""}`,
    },
  );
}

/** One run of the publishing: what it publishes, for which pause, and how. */
interface Run {
  deps: PhaseDeps;
  options: ProvisionOptions;
  services: ProvisionServices;
  git: GitClient;
  github: GitHubSetup;
  /** The promoted plan. */
  plan: DeployPlan;
  /** The plan as it was before the promotion, for what the promotion changes. */
  before: DeployPlan;
  pause: PromotePause;
  /** The databases the pause's promotions moved. */
  databases: string[];
  /** The command that goes on. */
  rerun: string;
  /** The flags of the environment's commands. */
  flags: string;
}

/**
 * `plan` before the promotions since `since`: each database they moved back on the server its
 * record names as the stopped old primary, with its standby where it is the primary now.
 */
function beforePromotion(plan: DeployPlan, since: string): { before: DeployPlan; names: string[] } {
  const records = Object.entries(plan.deployment.replicas ?? {}).filter(([, record]) =>
    promotionRecorded({ record }, since),
  );
  const from = new Map(records.map(([name, record]) => [name, record.server]));
  const now = new Map(plan.services.map((service) => [service.name, primaryServer(service)]));
  const before: DeployPlan = {
    ...plan,
    services: plan.services.map((service) => {
      const old = from.get(service.name);
      if (old === undefined) return service;
      const { server: _now, ...rest } = service;
      return {
        ...rest,
        ...(old === APP_SERVER ? {} : { server: old }),
        ...(service.replica === undefined
          ? {}
          : { replica: { ...service.replica, server: primaryServer(service) } }),
      };
    }),
    deployment: {
      ...plan.deployment,
      placement: { ...plan.deployment.placement, ...Object.fromEntries(from) },
      replicas: Object.fromEntries(
        Object.entries(plan.deployment.replicas ?? {}).map(([name, record]) => {
          if (!from.has(name)) return [name, record];
          const { fencedAt: _stopped, ...standby } = record;
          return [name, { ...standby, server: now.get(name) ?? record.server }];
        }),
      ),
    },
  };
  return { before, names: [...from.keys()] };
}

/**
 * The files the promotion changes, as they are with it: those of the deploy that say where a
 * service runs, rendered from this computer's records alone, that differ from the ones before it,
 * with every file of a pipeline's set when one of them does ({@link pipelineSets}).
 * The infrastructure's files stay: they go with the plan that applies them, at the provision after
 * the move. The proxy's stay too: a promotion changes nothing in them, and only Cloudflare says
 * which addresses they trust.
 */
async function promotedFiles(run: Run): Promise<RenderedFile[]> {
  const { deps, plan, before, github } = run;
  const { context } = await recordedRenderContext(deps, plan, {
    github: { owner: github.owner, repo: github.repo },
    createDeployKey: false,
    cannot: "cannot render the promotion's files",
  });
  const render = (one: DeployPlan) => [
    renderCompose(one, {
      serverAgent: context.serverAgent,
      opscrewVersion: context.opscrewVersion,
      loadBalancerStage: context.loadBalancerStage,
    }),
    ...(one.servers ?? []).map(({ name }) =>
      renderServerCompose(one, name, { loadBalancerStage: context.loadBalancerStage }),
    ),
    ...renderRuntimeFiles(one, context),
    ...renderWorkflowFiles(one, context),
  ];
  const old = new Map(render(before).map((file) => [file.path, file.content]));
  const files = render(plan);
  const differs = ({ path, content }: RenderedFile) => old.get(path) !== content;
  const together = new Set(
    pipelineSets(files)
      .filter((set) => set.files.some(differs))
      .flatMap((set) => set.files.map(({ path }) => path)),
  );
  return files.filter((file) => differs(file) || together.has(file.path));
}

/** The pull request of the promotion's files. */
async function proposal(run: Run, facts: BranchFacts, paused: PauseLookup): Promise<Proposal> {
  const { deps, plan, databases } = run;
  const subject = `the promotion of ${listText(databases)} for ${plan.app.name}`;
  return branchProposal(deps, plan, facts, {
    paused,
    flag: (await planWhere(deps.paths.root, plan)).flag,
    own: {
      title: `OpsCrew: ${subject}`,
      commitMessage: `chore(opscrew): ${subject}\n\nGenerated by OpsCrew ${deps.version} from ${planFile(plan)}.`,
      intro: [
        `\`opscrew db promote\` made the standby of ${listText(databases)} the primary. This pull request publishes what follows from it: where ${databases.length === 1 ? "that database runs" : "those databases run"}, in the plan (\`${planFile(plan)}\`) and the deployment files.`,
      ],
    },
    merge: [
      `The deploys of **${checkEnvironmentKey(plan)}** are paused until \`${run.rerun}\` runs again after the merge, so merging this deploys nothing by itself.`,
    ],
  });
}

/** A deploy secret that takes the new primary's address, with the variables that change in it. */
interface ChangedSecret {
  place: SecretPlace;
  value: string;
  names: string[];
}

/** What {@link changedSecrets} found. */
interface SecretChange {
  set: ChangedSecret[];
  /** The app's settings among them, for OpsCrew's record of the app's values. */
  appEnv?: string;
  /** The user's own values this computer recorded with another value than the server has. */
  recorded: string[];
  /** Planned values the server doesn't have yet, given from this computer: the user's, generated. */
  added: string[];
  /** Planned values neither the server nor this computer has. */
  missing: string[];
  /** Values on the server this computer recorded, which the plan doesn't have: they stay. */
  kept: string[];
  /** Values on the server that neither the plan nor this computer's record has: left out. */
  removed: string[];
  hash: string;
}

/** The app's settings on its server (plus any deployed encrypted variable names, M1). */
async function serverAppEnv(
  run: Run,
): Promise<{ text: string; encryptedNames: ReadonlySet<string> | undefined }> {
  const { deps, plan, services, rerun } = run;
  const words = serverWords(APP_SERVER);
  const failed = (said: string, host?: string) =>
    new OpsCrewError(
      "COMMAND_FAILED",
      replaceNames(
        deps.redactor.redact(
          `OpsCrew could not read the app's settings on ${words}: ${said.replace(/\.$/, "")}. Nothing was changed.`,
        ),
        host === undefined ? [] : [host],
        words,
      ),
      {
        hint: `The deploy secrets take their other values from there. Check that ${words} is on and reachable (\`opscrew status\`), then run \`${rerun}\` again. The move needs that server too: its finish deploys the app there.`,
      },
    );
  const { remote } = await moveShell(deps, plan, services, APP_SERVER);
  const result = await remote
    .run(`cat ${appDir(plan)}/app.env`, { timeoutMs: 60_000 })
    .catch((error: unknown) => {
      throw failed(reasonOf(error), remote.host);
    });
  if (result.exitCode !== 0) {
    throw failed(result.stderr.trim() || `exit code ${result.exitCode}`, remote.host);
  }
  const encryptedNames = await readServerEncryptedEnvNames(
    remote,
    plan,
    "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
    // The promotion holds the deploys itself.
    "the promotion is published",
  );
  return { text: result.stdout, encryptedNames };
}

/**
 * Whose the app's settings are: `mine`, the names of the user's own values in `plan`, and `filled`,
 * whether OpsCrew fills a name in itself (a service's, a bucket's or the storage server's settings,
 * a rotated secret's previous values).
 */
function ownValues(plan: DeployPlan): { mine: string[]; filled: (name: string) => boolean } {
  const names = new Set<string>([
    ...serviceFilledNames(plan),
    ...previousValueVariables(plan),
    ...(linksServer(plan) === undefined ? [] : STORAGE_SERVER_NAMES),
  ]);
  // The move changes a bucket's settings, and the record doesn't hold its key.
  const bucket = providerBucket(plan) !== undefined;
  const filled = (name: string) =>
    names.has(name) || (bucket && storageVariableKind(name) !== undefined);
  const mine = plan.app.env.flatMap(({ name, source }) =>
    source === "user" && !filled(name) ? [name] : [],
  );
  return { mine, filled };
}

/** The refusal of a change whose settings `names` on the server aren't those this computer knows. */
function unknownSettings(run: Run, names: readonly string[]): OpsCrewError {
  const { plan, rerun, flags } = run;
  const one = names.length === 1;
  const server = serverWords(APP_SERVER);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${listText(names)} on ${server} ${one ? "is" : "are"} neither what this computer has for the new primary of ${listText(run.databases)} nor for the old one, so OpsCrew can't tell which ${one ? "it names" : "they name"}. Nothing was changed.`,
    {
      hint: `Another computer may have changed a password since: pull the latest ${planFile(plan)} and the files beside it, run \`opscrew secrets restore${flags}\`, then \`${rerun}\` again. If someone changed ${one ? "it" : "them"} by hand in ${appDir(plan)}/app.env there, put back what OpsCrew wrote first.`,
    },
  );
}

/**
 * The deploy secrets the promotion changes, for every server that runs the app: the ones whose env
 * file `opscrew db promote` rewrites there (no service's own env file names another service). The
 * app's other settings are those its server runs with; the user's own ({@link ownValues}) are this
 * computer's record's where it has another value, since `opscrew values set` changes them there, and
 * go once neither the plan nor the record has them, as after `opscrew values unset`. What OpsCrew
 * fills in or generated is the server's, where another computer may have changed it since; a
 * generated value the server never got is this computer's.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a setting on the server isn't one this computer
 * knows, with the old primary or the new one: storing it would leave the app where it is.
 */
async function changedSecrets(run: Run): Promise<SecretChange> {
  const { deps, plan, before, github } = run;
  const switches = await serverSwitches(deps, before, plan);
  const created = await createdSwitch(deps, before, plan);
  const passwords = await keptServiceSecrets(deps, plan);
  const files = switches.flatMap(({ server, files }) =>
    files.map(({ file, changes }) => ({ server, file, changes })),
  );
  const own = switches.find(({ server }) => server === APP_SERVER)?.files ?? [];
  const recorded: string[] = [];
  const added: string[] = [];
  const missing: string[] = [];
  const kept: string[] = [];
  const removed: string[] = [];
  let appEnv: string | undefined;
  const values = new Map<string, string>();
  if (files.some(({ file }) => file === "app.env")) {
    const encrypted = await readEncryptedEnvNames(
      deps,
      plan,
      "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
    );
    const changes = own.find(({ file }) => file === "app.env")?.changes ?? new Map();
    const serverRead = await serverAppEnv(run);
    appEnv = withEnvChanges(serverRead.text, changes);
    for (const [name, value] of readAppEnvText(appEnv)) values.set(name, value);
    // Before any is left out: none may be shown.
    registerAppValues(deps, plan, values);
    const encryptedNames =
      encrypted === undefined && serverRead.encryptedNames === undefined
        ? undefined
        : new Set([...(encrypted?.names ?? []), ...(serverRead.encryptedNames ?? [])]);
    let strippedEncrypted = false;
    if (encryptedNames !== undefined) {
      for (const name of encryptedNames) {
        if (values.delete(name)) strippedEncrypted = true;
      }
    }
    const unknown = [...changes].flatMap(([name, [, now]]) =>
      values.has(name) && values.get(name) !== now ? [name] : [],
    );
    if (unknown.length > 0) throw unknownSettings(run, unknown);
    const record = (await readAppValues(deps))?.app ?? {};
    const { mine, filled } = ownValues(plan);
    // A value that left the encrypted file since the last deploy is the user's own again. The
    // promotion holds the deploys, so none can run first.
    // What the last deploy decrypted stands for a file whose names nothing here can read.
    const stillEncrypted =
      encrypted?.unread === true ? serverRead.encryptedNames : encrypted?.names;
    for (const name of mine) {
      if (stillEncrypted?.has(name)) continue;
      const value = record[name];
      if (value === undefined || changes.has(name) || values.get(name) === value) continue;
      (values.has(name) ? recorded : added).push(name);
      values.set(name, value);
    }
    const generated =
      (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema))?.env ?? {};
    for (const variable of plan.app.env) {
      const { name } = variable;
      if (
        values.has(name) ||
        isBuildValue(variable) ||
        name === "PORT" ||
        stillEncrypted?.has(name)
      ) {
        continue;
      }
      const value = variable.source === "generated" ? generated[name] : undefined;
      if (value !== undefined) {
        values.set(name, value);
        added.push(name);
      } else if (variable.optional !== true) missing.push(name);
    }
    const planned = new Set(plan.app.env.map((variable) => variable.name));
    for (const name of [...values.keys()]) {
      if (planned.has(name) || filled(name) || changes.has(name)) continue;
      if (Object.hasOwn(record, name)) {
        kept.push(name);
        continue;
      }
      values.delete(name);
      removed.push(name);
    }
    if (strippedEncrypted || recorded.length + added.length + removed.length > 0)
      appEnv = values.size === 0 ? "" : appEnvText(Object.fromEntries(values));
    registerAppValues(deps, plan, values);
  }
  const app = Object.fromEntries(values);
  const secretOf = (server: string, file: string): { name: string; value: string | undefined } => {
    const own = server === APP_SERVER;
    const copy = copyServerEnvSecrets(server);
    if (file === RELEASE_DB_ENV.file) {
      return { name: RELEASE_DB_ENV.secret, value: releaseDbEnvFile(plan, passwords) };
    }
    if (file === WORKER_DB_ENV.file) {
      return own
        ? { name: WORKER_DB_ENV.secret, value: workerDbEnvFile(plan, passwords) }
        : { name: copy.workerDbEnv, value: workerDbEnvFile(plan, passwords, server) };
    }
    return own
      ? { name: DEPLOY_SECRETS.appEnv, value: appEnv }
      : {
          name: copy.appEnv,
          value: copyServerAppEnv(
            plan,
            { values: { app, build: {}, services: passwords } },
            server,
          ),
        };
  };
  // The copies on servers created on demand (100) have one of each together.
  const copies =
    created.length === 0
      ? {}
      : copyEnvSecrets(plan, { values: { app, build: {}, services: passwords } });
  const changed = [
    ...files.map(({ server, file, changes }) => ({ ...secretOf(server, file), changes })),
    ...created.map(({ secret, changes }) => ({ name: secret, value: copies[secret], changes })),
  ];
  const set = changed.flatMap(({ name, value, changes }): ChangedSecret[] => {
    if (value === undefined) return [];
    deps.redactor.addLiteral(value, "deploy-secret");
    return [{ place: deploySecretPlace(plan, name), value, names: [...changes.keys()] }];
  });
  return {
    set,
    ...(own.some(({ file }) => file === "app.env") && appEnv !== undefined ? { appEnv } : {}),
    recorded,
    added,
    missing,
    kept,
    removed,
    hash: sha256Hex(
      canonicalJson({
        action: "promotion",
        environment: deps.paths.environment,
        repository: `${github.owner}/${github.repo}`,
        since: run.pause.since,
        set: set.map(({ place, value }) => ({ ...place, sha256: sha256Hex(value) })),
      }),
    ),
  };
}

/** The approval of {@link changedSecrets}: names only. */
function secretsText(run: Run, change: SecretChange): { title: string; details: string } {
  const { plan, databases } = run;
  return {
    title: `Give ${change.set.length} deploy secret${change.set.length === 1 ? "" : "s"} of ${checkEnvironmentKey(plan)} the new address of ${listText(databases)}`,
    details: [
      `These deploy secrets still name the server where ${listText(databases)} ran before the promotion, and a deploy would write that on the app's servers again. They take the new primary's address (names only; the values are encrypted on this computer before upload and never shown):`,
      ...change.set.map(({ place, names }) => `  ${placeText(place)}: ${names.join(", ")}`),
      "The other settings in them stay as the app's server has them.",
      ...(change.recorded.length === 0
        ? []
        : [
            `This computer's value replaces the server's for ${listText(change.recorded)}: they differ, and OpsCrew can't tell which is newer. If the server's is, run this on the computer that set it.`,
          ]),
      ...(change.added.length === 0
        ? []
        : [
            `The app's server doesn't have ${listText(change.added)} yet, so this computer's ${change.added.length === 1 ? "value goes" : "values go"} there.`,
          ]),
      ...(change.missing.length === 0
        ? []
        : [
            `${listText(change.missing)} ${change.missing.length === 1 ? "is" : "are"} in the plan, but the app's server doesn't have ${change.missing.length === 1 ? "it" : "them"} yet and OpsCrew has no value to give here: \`opscrew provision\` adds ${change.missing.length === 1 ? "it" : "them"} after the move.`,
          ]),
      ...(change.kept.length === 0
        ? []
        : [
            `${listText(change.kept)} ${change.kept.length === 1 ? "stays: it is" : "stay: they are"} on the server and in this computer's record of the app's values, but not in the plan. If another computer removed ${change.kept.length === 1 ? "it" : "them"}, run \`opscrew values unset ${change.kept.join(" ")}${run.flags}\` here after the move.`,
          ]),
      ...(change.removed.length === 0
        ? []
        : [
            `${listText(change.removed)} ${change.removed.length === 1 ? "is" : "are"} on the server, but neither in the plan nor in this computer's record of the app's values, so OpsCrew leaves ${change.removed.length === 1 ? "it" : "them"} out: the app no longer has ${change.removed.length === 1 ? "it" : "them"} from the next deploy on. If the app needs ${change.removed.length === 1 ? "it" : "them"}, refuse this and run it on the computer that set ${change.removed.length === 1 ? "it" : "them"}, or pull the latest plan first.`,
          ]),
      ...(change.appEnv === undefined
        ? []
        : [
            "GitHub's secrets can't be read back. If another computer changed one of the app's values and no deploy has brought it to the server yet, this puts the older one in its place: run this on that computer instead.",
          ]),
      `Hash: ${change.hash}`,
    ].join("\n"),
  };
}

/** Where the hash of the change of secrets that was stored last is kept. */
const storedFile = (run: Run) => moveFolder(run.deps.paths, "promotion-secrets.json");

/** True when no secret changes, or an earlier run stored exactly this change. */
async function secretsStored(run: Run, change: SecretChange): Promise<boolean> {
  return change.set.length === 0 || (await recordedHash(storedFile(run))) === change.hash;
}

/** Stores the changed secrets after their approval; nothing once an earlier run stored them. */
async function storeSecrets(run: Run, change: SecretChange): Promise<void> {
  const { deps, plan, github } = run;
  if (await secretsStored(run, change)) return;
  await requestApproval(deps, {
    kind: "github-secrets",
    ...secretsText(run, change),
    hash: change.hash,
    refused: {
      plan: "change of the deploy's GitHub secrets",
      unchanged: `No GitHub secret was changed, and the deploys of ${checkEnvironmentKey(plan)} stay paused.`,
      again: run.rerun,
    },
  });
  for (const { place, value } of change.set) {
    await setSecretAt(deps, github, place, value, "provision", { fromServer: true });
  }
  if (change.appEnv !== undefined) await recordAppEnvText(deps, plan, change.appEnv);
  // Only now: a run that stopped between two of them stores them all again.
  await recordHash(storedFile(run), change.hash);
  deps.reporter.success(
    `The deploy secrets of ${checkEnvironmentKey(plan)} hold the new address of ${listText(run.databases)}.`,
  );
}

/** Those of `files` the deploys' branch doesn't hold as OpsCrew writes them, its pins aside. */
async function notOnBranch(run: Run, files: readonly RenderedFile[]): Promise<string[]> {
  const { deps, github, plan } = run;
  const branch = workflowBranch(plan, github.defaultBranch);
  const missing: string[] = [];
  for (const file of files) {
    const text = await github.api.fileText?.(github.owner, github.repo, file.path, branch);
    const same =
      text !== undefined && sameRenderedCopy(text, prepareRenderedFile(file, text, deps.version));
    if (!same) missing.push(file.path);
  }
  return missing;
}

/** Commits and proposes the promoted plan and `files`, after the approval of those that changed. */
async function publish(run: Run, files: readonly RenderedFile[]): Promise<PublishResult> {
  const { deps, git, github, plan, options } = run;
  const { root } = deps.paths;
  await requireDeployCheckout(git, plan, "provision");
  const chosen = await chooseDeployBranch(deps, git, github, plan, "provision");
  await approveAndWriteRenderedFiles(deps, root, files, { what: FILES });
  return commitAndPropose(deps, {
    git,
    github,
    plan,
    chosen,
    files: [],
    paths: [...files.map(({ path }) => path), toPosixRelative(root, deps.paths.files.plan)],
    what: FILES,
    push: options.push !== false,
    phase: "provision",
    describe: (facts, paused) => proposal(run, facts, paused),
  });
}

/** What the run would do, with `--plan-only`. */
async function show(
  run: Run,
  o: { files: readonly RenderedFile[]; published: boolean; change: SecretChange },
): Promise<void> {
  const { deps, plan, github, rerun } = run;
  const branch = workflowBranch(plan, github.defaultBranch);
  const key = checkEnvironmentKey(plan);
  if (o.published) {
    deps.reporter.info(`${branch} holds ${FILES} already.`);
  } else {
    const diff = await diffRenderedFiles(deps.paths.root, o.files, { version: deps.version });
    const changed = [...diff.created, ...diff.changed].map(({ path }) => path);
    deps.reporter.info(
      [
        `OpsCrew would commit ${FILES} and open a pull request into ${branch}:`,
        ...[planFile(plan), ...o.files.map(({ path }) => path)].map(
          (path) => `  ${path}${changed.includes(path) ? " (written again)" : ""}`,
        ),
      ].join("\n"),
    );
  }
  const stored = await secretsStored(run, o.change);
  const text = secretsText(run, o.change);
  deps.reporter.info(
    stored
      ? "The deploy secrets hold the new primary's address already."
      : `${text.title}\n${text.details}`,
  );
  deps.reporter.info(
    `The deploys of ${key} resume once ${branch} holds those files and the secrets are stored. Nothing was changed. Run \`${rerun}\` to do it.`,
  );
}

/** That the deploys stay paused, and `why` with what to do. */
function waitingText(run: Run, why: string): string {
  return `The deploys of ${checkEnvironmentKey(run.plan)} stay paused: ${why}`;
}

/**
 * Publishes a database's promotion while `plan`'s zone moves to another Cloudflare account (see
 * the module's comment), for `opscrew provision`; `undefined` when the deploys are not paused for
 * one, so provision waits for the move as always. With `planOnly` it shows the files, the change
 * of the secrets with its hash and what is left, and changes nothing; with `push: false` it only
 * commits: the pause stays then. With `secrets: false` it stores nothing, so the pause stays unless
 * an earlier run stored this change already.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a plan that doesn't record the promotion, and
 * `COMMAND_FAILED` when the app's server can't be read (nothing is changed either way);
 * `APPROVAL_REFUSED` when an approval is not given, saying what stayed.
 */
export async function publishPromotionDuringMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions = {},
): Promise<ProvisionResult | undefined> {
  const move: CloudflareMove | undefined = plan.cloudflareMove;
  const replicas = plan.deployment.replicas ?? {};
  if (move === undefined || Object.keys(replicas).length === 0) return undefined;
  if (!onGitHub(plan.cicd)) return undefined;
  const services = options.services ?? {};
  // Without a promotion on record, a computer or a token that can't tell is no reason to stop
  // with another message than the move's.
  const promoted = Object.values(replicas).some((record) => record.fencedAt !== undefined);
  const found = await (async () => {
    const git = await requireGitRepo(deps);
    const github = await setupGitHub(deps, git, services);
    return {
      git,
      github,
      pause: await (promoted ? deployPauseOf : readableDeployPause)(github, plan),
    };
  })().catch((error: unknown) => {
    if (promoted || !isUserFacingError(error)) throw error;
    return undefined;
  });
  if (found?.pause?.reason !== "promote") return undefined;
  const { git, github, pause } = found;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const rerun = `opscrew provision${flags}`;
  if (!promotionRecorded(replicas, pause.since)) {
    throw promotionNotRecorded(plan, pause, {
      rerun,
      flags,
      defaultBranch: github.defaultBranch,
    });
  }
  const { before, names } = beforePromotion(plan, pause.since);
  const run: Run = {
    deps,
    options,
    services,
    git,
    github,
    plan,
    before,
    pause,
    databases: names,
    rerun,
    flags,
  };
  const branch = workflowBranch(plan, github.defaultBranch);
  const key = checkEnvironmentKey(plan);
  const shell = (server: string) => moveShell(deps, plan, services, server);
  deps.reporter.step(
    `${move.zone} is moving to another Cloudflare account: publishing only the promotion of ${listText(names)}`,
  );

  // Every one of these secrets holds passwords this computer keeps: never older ones than the
  // servers', which the release command, the workers and the copies could no longer log in with.
  await assertValuesCurrent(deps);
  // Everything read first: a run that can't store the secrets publishes nothing either.
  const change = await changedSecrets(run);
  const files = await promotedFiles(run);
  const published =
    (await promotionOnBranch(github, plan, pause.since, shell)).merged &&
    (await notOnBranch(run, files)).length === 0;
  const secretsHash = (await secretsStored(run, change)) ? {} : { secretsHash: change.hash };
  if (options.planOnly === true) {
    await show(run, { files, published, change });
    return { applied: false, outputs: {}, promotion: { ...secretsHash, resumed: false } };
  }
  const dropped = files.some(({ path }) => path === plan.cicd.workflowPath)
    ? droppedRuntime(plan)
    : undefined;
  if (dropped !== undefined && !published) {
    // Not a stop: the app has to follow its new primary, and the plan can't change during the move.
    deps.reporter.warn(
      `The Buildpacks builder of this OpsCrew version doesn't offer ${dropped.name} ${dropped.version}, so the deploys after this promotion can't build ${plan.app.name} until it is on ${dropped.name} ${dropped.next} or built with Railpack. \`${rerun}\` says how once the move is finished.`,
    );
  }
  const result = published ? undefined : await publish(run, files);
  const done = (resumed: boolean): ProvisionResult => ({
    applied: false,
    outputs: {},
    ...(result === undefined
      ? {}
      : {
          branch: result.branch,
          base: result.base,
          published: result.published,
          pushed: result.pushed,
          ...(result.prUrl === undefined ? {} : { prUrl: result.prUrl }),
        }),
    promotion: { ...secretsHash, resumed },
  });
  if (options.secrets === false && !(await secretsStored(run, change))) {
    deps.reporter.warn(
      waitingText(
        run,
        `this run stored no deploy secrets, and those on GitHub may still hold the old primary's address. Run \`${rerun}\` in a terminal to store them.`,
      ),
    );
    return done(false);
  }
  await storeSecrets(run, change);
  // The plan's own checks come first (`resumePromotedDeploys`): most often it isn't merged yet.
  const { merged } = await promotionOnBranch(github, plan, pause.since, shell);
  const missing = merged ? await notOnBranch(run, files) : [];
  if (missing.length > 0) {
    deps.reporter.warn(
      waitingText(
        run,
        `${branch} doesn't have ${listText(missing)} as OpsCrew writes ${missing.length === 1 ? "it" : "them"} for the promoted database, so a deploy from there could start the old primary again. Run \`${rerun}\` again and approve OpsCrew's copy, then merge its pull request. If you keep your own copy and it has the database on its new server, remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables).`,
      ),
    );
    return done(false);
  }
  const resumed = await resumePromotedDeploys(deps, github, plan, pause, rerun, shell);
  if (resumed) {
    deps.reporter.info(
      `The move of ${move.zone} can go on. ${cloudflareMoveNext(move, plan.app.key)} Provision waits for it again.`,
    );
  }
  return done(resumed);
}
