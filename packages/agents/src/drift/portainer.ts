import { isAbsolute, join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  DEPLOY_COMPOSE_FILE,
  type DesiredValueFingerprints,
  inspectCertificate,
  type PortainerFacts,
  planStacks,
  type StackPlan,
  valueFingerprint,
  valueFingerprints,
} from "@opscrew/connector-portainer";
import type { ResourceChange, ResourceDrift } from "@opscrew/contracts";
import { SWARM_GATE_SCRIPT } from "@opscrew/controllers";
import { exists, OpsCrewError, readTextIfExists, sha256Hex, tfstateFile } from "@opscrew/core";
import {
  fillPortainerStack,
  PORTAINER_RELEASE_PLACEHOLDER,
  PORTAINER_STACK_VARIABLES,
  PORTAINER_STAGE_MARK,
  portainerSecretVariables,
  portainerStackEnvKeys,
  portainerStackTemplatePath,
  portainerTarget,
  type RenderedSwarmStack,
  renderPlaceholderStack,
  renderSwarmScalerStack,
  SWARM_SCALER_MANAGED_MARKER,
  swarmAppVariable,
  swarmScalerStackName,
} from "@opscrew/iac-templates";
import { type DeployPlan, ghcrImageFor, type PortainerDeployTarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { builderBranch } from "../environments/branches";
import {
  portainerSwarmStack,
  readSwarmDataNode,
  swarmDataNode,
  swarmEnvKeys,
  withSwarmStack,
  withSwarmTemplate,
} from "../portainer/swarm";
import {
  type CloudflareSetup,
  portainerCloudflare,
  setupCloudflare,
  setupGitHub,
} from "../provision/credentials";
import {
  ensurePortainerValueKey,
  portainerContainerUrl,
  portainerValueKeyFile,
  portainerWebhookId,
  REGISTRY_TOKEN_VAR,
  REPOSITORY_TOKEN_VAR,
  requirePortainerConnection,
  requirePortainerToken,
  setPortainerOrigin,
} from "../provision/portainer";
import {
  deploymentFiles,
  deploymentRenderContext,
  readRequirements,
  withCloudflareZone,
} from "../provision/render";
import { providerBucket, requireStorageKey, storageLogin } from "../provision/storage";
import {
  type AppEnvironment,
  adapterBlocked,
  assembleAppEnv,
  committedStackPins,
  deployBranchOf,
  desiredStacks,
  diffRenderedFiles,
  gitClient,
  heldPreviousValues,
  inspectRecordedPortainer,
  type PortainerConnection,
  pinnedPublicKey,
  portainerClientFor,
  readValidJson,
  recordedStack,
  type StorageLogin,
  setPortainerRecordsAddress,
  stateContents,
  stringOutput,
} from "../shared";
import {
  GeneratedValuesSchema,
  generatedValuesFile,
  registerAppSecrets,
} from "../shared/app-secrets";
import { encryptedValues } from "../shared/values-file";
import { cloudflareRulesDrift } from "./cloudflare-rules";
import {
  compareInfrastructure,
  driftEngine,
  finishDriftReport,
  inspectState,
  storageDrift,
} from "./infra";
import { portainerSwarmAddonDifferences } from "./swarm-addons";
import type { DriftOptions, DriftReport, PortainerDifference } from "./types";
import { workflowDrift } from "./workflow";

/** Said when the plan has no Cloudflare root and the state holds nothing either. */
const NO_CLOUDFLARE_NOTE =
  "OpsCrew manages no Cloudflare resources for this app (it serves the app without a Cloudflare Tunnel), so there are none to compare; your Portainer, the deploy branch and the generated files were checked.";

/** Said when the app's values cannot be read on this computer without asking for them. */
const APP_VALUES_NOTE = `OpsCrew compared the names of the app stack's variables in Portainer, not their values: it reads the production values only from the file OPSCREW_APP_ENV_FILE names (as \`opscrew provision\` does in scripts), together with the values it generated on this computer. Set OPSCREW_APP_ENV_FILE and run \`opscrew drift\` again to compare the values too (by keyed fingerprints; no value is shown).`;

/** Said when the file with the app's values is encrypted. */
const encryptedValuesNote = (file: string, tool: string) =>
  `OpsCrew compared the names of the app stack's variables in Portainer, not their values: ${file}, which OPSCREW_APP_ENV_FILE names, is encrypted with ${tool}, and OpsCrew can't decrypt it. Decrypt it into a file outside the repository, set OPSCREW_APP_ENV_FILE to that file and run \`opscrew drift\` again to compare the values too (by keyed fingerprints; no value is shown).`;

/**
 * Said on a Docker Swarm when OpsCrew's record of the node that keeps the app's data is missing:
 * the stack file names that node, so it is not compared, and Portainer is compared with the
 * node it reaches.
 */
export const SWARM_NO_PIN_NOTE =
  "OpsCrew did not compare the app's Swarm stack file: its record of the Swarm node that keeps the app's data (portainer-swarm.json in .opscrew) is missing, and the file names that node. Your Portainer was compared as `opscrew provision` would set it up, on the node Portainer reaches; that run records the node again.";

/** Said when provision's record of the values it generated cannot be read. */
const DAMAGED_GENERATED_VALUES_NOTE =
  "OpsCrew did not compare the values it generated for the app's stack (such as the database password): its record of them, generated_values.json in OpsCrew's folder for this project, is damaged, so they compare as Portainer has them.";

/** Said when the value key is not on this computer. */
const NO_VALUE_KEY_NOTE =
  "OpsCrew compared the names of the stacks' variables, not their values: its value key for your Portainer (portainer-env.key in OpsCrew's folder for this project) is not on this computer. Run `opscrew drift` on the computer that ran `opscrew provision` to compare the values too.";

/**
 * The fingerprints of `keys` as Portainer holds them, standing in for values this computer cannot
 * read: they compare as unchanged, a key Portainer lacks as changed (it differs anyway).
 */
function asRemote(
  key: Uint8Array,
  remote: Record<string, string> | undefined,
  keys: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    keys.map((name) => [name, remote?.[name] ?? valueFingerprint(key, name, "")]),
  );
}

/** Stands for a value provision would generate now: this computer does not know it. */
const UNKNOWN = "__OPSCREW_DRIFT_UNKNOWN__";

/**
 * The app stack's values as `opscrew provision` would send them, into `values` (by their names in
 * the stack; a value
 * this computer cannot know is left out, so it compares as Portainer has it): the production
 * values from the file `OPSCREW_APP_ENV_FILE` names, and the values provision generated, read from
 * its record without writing it or anything else (a damaged record adds a note to `notes`), with
 * `storage`, the bucket's key as {@link knownStorageLogin} has it. Gives the note to say when the
 * production values can't be read without asking for them, or at all.
 */
async function readAppValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  appKeys: readonly string[],
  values: Record<string, string | undefined>,
  notes: string[],
  storage: StorageLogin | undefined,
): Promise<string | undefined> {
  const envFile = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if (!envFile) return APP_VALUES_NOTE;
  const path = isAbsolute(envFile) ? envFile : join(deps.paths.root, envFile);
  const dotenvText = await readTextIfExists(path);
  if (dotenvText === undefined) return APP_VALUES_NOTE;
  const encrypted = encryptedValues(envFile, dotenvText);
  if (encrypted !== undefined) return encryptedValuesNote(envFile, encrypted.tool);
  const generatedFile = generatedValuesFile(deps);
  const previous = await readValidJson(generatedFile, GeneratedValuesSchema);
  if (previous === undefined && (await exists(generatedFile))) {
    notes.push(DAMAGED_GENERATED_VALUES_NOTE);
  }
  let environment: AppEnvironment;
  try {
    environment = await assembleAppEnv({
      plan,
      dotenvText,
      // A value provision would generate now is unknown here: it compares as Portainer has it.
      password: () => UNKNOWN,
      ...(storage !== undefined ? { storage } : {}),
      ...(previous !== undefined
        ? {
            previous: {
              ...(previous.dbPassword !== undefined ? { dbPassword: previous.dbPassword } : {}),
              ...(previous.env !== undefined ? { env: previous.env } : {}),
              ...(previous.services !== undefined ? { services: previous.services } : {}),
            },
          }
        : {}),
    });
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "INVALID_INPUT") return APP_VALUES_NOTE;
    throw error;
  }
  const known = (value: string | undefined) =>
    value === undefined || value.includes(UNKNOWN) ? undefined : value;
  // A Swarm's stack may hold one under another name; any other target has none that needs it.
  for (const name of appKeys) {
    values[swarmAppVariable(name)] = known(environment.values.app[name] ?? "");
  }
  const { db, services } = environment.values;
  values[PORTAINER_STACK_VARIABLES.dbUser] = known(db?.user);
  values[PORTAINER_STACK_VARIABLES.dbName] = known(db?.name);
  // Each service's secrets (Postgres's password among them) as the stack's variables hold them.
  for (const { service, secret, variable } of portainerSecretVariables(plan)) {
    values[variable] = known(services[service]?.[secret]);
  }
  await registerAppSecrets(deps, plan, environment);
  return undefined;
}

/**
 * The key of the app's bucket at a provider this computer has (the environment's or OpsCrew's
 * copy, never asked for), read once for the bucket's root and the app's values. An R2 bucket's
 * root needs none, so without one its key is just unknown here; a Hetzner or Spaces bucket's root
 * needs it, so without one drift stops with the steps, as on a server.
 */
async function knownStorageKey(
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<StorageLogin | undefined> {
  const bucket = providerBucket(plan);
  if (bucket === undefined) return undefined;
  return requireStorageKey(deps, plan, {}, { command: "opscrew drift", asks: false }).catch(
    (error: unknown) => {
      const missing = error instanceof OpsCrewError && error.code === "CREDENTIALS_MISSING";
      if (bucket.provider === "r2" && missing) return undefined;
      throw error;
    },
  );
}

/**
 * The app's login to its bucket at a provider as provision gives it, from `key`
 * ({@link knownStorageKey}); without one its variables compare as Portainer has them. Undefined
 * without such a bucket.
 */
function knownStorageLogin(
  plan: DeployPlan,
  key: StorageLogin | undefined,
  account: CloudflareSetup | undefined,
): StorageLogin | undefined {
  if (providerBucket(plan) === undefined) return undefined;
  return storageLogin(plan, key ?? { accessKeyId: UNKNOWN, secretAccessKey: UNKNOWN }, account);
}

/** What the value comparison needs to know, and what it could not compare. */
interface ValueInputs {
  key: Uint8Array;
  plan: DeployPlan;
  target: PortainerDeployTarget;
  facts: PortainerFacts;
  connection: PortainerConnection;
  outputs: Record<string, unknown> | undefined;
  repositoryPrivate: boolean;
  imagePrivate: boolean;
  /** Reads the certificate Portainer presents (a TLS handshake, nothing sent). */
  inspectCertificate: typeof inspectCertificate;
  /** The app's login to its bucket at a provider (see {@link knownStorageLogin}). */
  storage: StorageLogin | undefined;
  /** On a Docker Swarm: the app's Swarm stack, whose variables its `Env` holds. */
  swarm: RenderedSwarmStack | undefined;
}

/**
 * The keyed fingerprints of the values `opscrew provision` would send now, computed as provision
 * does (the app's values, OpsCrew's own, the webhook, the updater's or the connector's), without
 * asking for anything and without creating anything: what this computer cannot read compares as
 * Portainer has it (see {@link asRemote}), and `notes` say so. The values never leave memory.
 */
async function desiredFingerprints(
  deps: PhaseDeps,
  input: ValueInputs,
  notes: string[],
  differences: PortainerDifference[],
): Promise<DesiredValueFingerprints> {
  const { key, plan, target, facts, connection } = input;
  const outputs = input.outputs ?? {};
  const stackOf = (role: "app" | "updater" | "tunnel-connector") =>
    recordedStack(connection, facts, role);
  // The stack's Env holds the previous values a rotation kept (`APP_PREVIOUS_KEYS`).
  const generated = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  const keys = portainerStackEnvKeys(plan, {
    previousValues: heldPreviousValues(plan, generated?.env),
  });
  const envKeys =
    input.swarm === undefined
      ? [...keys.app, ...keys.opscrew].sort()
      : swarmEnvKeys(input.swarm, heldPreviousValues(plan, generated?.env));

  // The app stack: the production values only from OPSCREW_APP_ENV_FILE, never asked for, and the
  // values provision generated, read without writing anything.
  const values: Record<string, string | undefined> = {};
  const unread = await readAppValues(deps, plan, keys.app, values, notes, input.storage);
  if (unread !== undefined) notes.push(unread);
  if (target.web.mode === "tunnel") {
    const token = stringOutput(outputs, "tunnel_token");
    if (token !== undefined) deps.redactor.addLiteral(token, "tunnel_token");
    values[PORTAINER_STACK_VARIABLES.tunnelToken] = token;
  }
  if (plan.security.basicAuth !== undefined && generated?.basicAuth !== undefined) {
    deps.redactor.addLiteral(generated.basicAuth, "basic-auth");
    values[PORTAINER_STACK_VARIABLES.basicAuth] = generated.basicAuth;
  }
  const remoteApp = asRemote(key, stackOf("app")?.envFingerprints, envKeys);
  const app: Record<string, string> = {};
  for (const name of envKeys) {
    const value = values[name];
    app[name] =
      value === undefined ? (remoteApp[name] as string) : valueFingerprint(key, name, value);
  }

  // The webhook: OpsCrew's record of it, never a new one.
  const webhookId = await portainerWebhookId(deps, { create: false });
  const appStack = stackOf("app");
  if (webhookId === undefined && appStack !== undefined) {
    differences.push({
      area: "stack",
      title: "OpsCrew's record of the app stack's webhook is not on this computer",
      detail:
        "`opscrew provision` makes a new webhook and sets it on the app's stack and the updater (you approve that plan as usual).",
    });
  }
  const webhook =
    webhookId !== undefined
      ? valueFingerprint(key, "webhook", webhookId)
      : (appStack?.autoUpdate?.webhookFingerprint ?? valueFingerprint(key, "webhook", ""));

  const out: DesiredValueFingerprints = {
    app,
    webhook,
    repositoryToken: valueFingerprint(
      key,
      "repositoryToken",
      input.repositoryPrivate ? (deps.env[REPOSITORY_TOKEN_VAR]?.trim() ?? "") : "",
    ),
    registryToken: valueFingerprint(
      key,
      "registryToken",
      input.imagePrivate ? (deps.env[REGISTRY_TOKEN_VAR]?.trim() ?? "") : "",
    ),
  };
  if (target.redeploy === "updater") {
    const updaterKeys = ["PORTAINER_PINNED_KEY", "PORTAINER_WEBHOOK_URL"];
    const remote = asRemote(key, stackOf("updater")?.envFingerprints, updaterKeys);
    out.updater =
      webhookId === undefined
        ? remote
        : valueFingerprints(key, {
            PORTAINER_WEBHOOK_URL: `${portainerContainerUrl(connection.url)}/api/stacks/webhooks/${webhookId}`,
            PORTAINER_PINNED_KEY: await pinnedPublicKey(deps, connection, input.inspectCertificate),
          });
  } else {
    const token = stringOutput(outputs, "portainer_tunnel_token");
    if (token !== undefined) deps.redactor.addLiteral(token, "portainer_tunnel_token");
    out.connector =
      token === undefined
        ? asRemote(key, stackOf("tunnel-connector")?.envFingerprints, ["TUNNEL_TOKEN"])
        : valueFingerprints(key, { TUNNEL_TOKEN: token });
  }
  return out;
}

/** The plan's changes and findings as drift: what `opscrew provision` would change in Portainer. */
function stackDifferences(plan: StackPlan): PortainerDifference[] {
  const out: PortainerDifference[] = [];
  for (const change of plan.changes) {
    if (change.state === "in-place") continue;
    const area = change.id === "registry" ? "registry" : "stack";
    out.push(
      change.state === "blocked"
        ? {
            area,
            title: `${change.title} (blocked)`,
            ...(change.reason !== undefined ? { detail: change.reason } : {}),
          }
        : {
            area,
            title: change.title,
            ...(change.reason !== undefined ? { detail: change.reason } : {}),
          },
    );
  }
  for (const finding of plan.findings) {
    out.push({ area: "portainer", title: finding.message, detail: finding.hint });
  }
  return out;
}

/** The first GHCR image pinned by digest in a stack file. */
function imageIn(file: string): string | undefined {
  return /ghcr\.io\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}/.exec(file)?.[0];
}

/**
 * The deploy branch's `compose.yaml` at `sha`, read with git (read-only: the commit is fetched from
 * where pushes go, no branch or ref is written). `undefined` when it cannot be read.
 */
async function deployBranchFile(
  deps: PhaseDeps,
  branch: string,
  sha: string,
): Promise<string | undefined> {
  const root = deps.paths.root;
  // Never a prompt for a login, never a lock that could get in the user's way, bounded in time.
  const options = {
    env: { ...deps.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    timeoutMs: 120_000,
  };
  const url = (
    await deps.runner.run("git", ["-C", root, "remote", "get-url", "--push", "origin"], options)
  ).stdout.trim();
  // A URL that looks like an option is never passed as one; the remote name is used instead.
  const source = url === "" || url.startsWith("-") ? "origin" : url;
  const fetched = await deps.runner.run(
    "git",
    [
      "-C",
      root,
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      // No remote-tracking ref is updated either, whatever the remote's fetch refspecs say.
      "--refmap=",
      source,
      `refs/heads/${branch}`,
    ],
    options,
  );
  if (fetched.exitCode !== 0) return undefined;
  const shown = await deps.runner.run(
    "git",
    ["-C", root, "show", `${sha}:${DEPLOY_COMPOSE_FILE}`],
    options,
  );
  return shown.exitCode === 0 ? shown.stdout : undefined;
}

/**
 * How the deploy branch differs from what the deploy workflow writes from OpsCrew's template: the
 * branch is gone while the app's stack deploys from it, it still holds the placeholder, it names
 * an image that is not the app's, or its file is not the template with that image filled in (the
 * release switch `run`, or `skip` as a rollback writes it).
 */
async function deployBranchDifferences(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    plan: DeployPlan;
    template: string | undefined;
    repo: string;
    appStackExists: boolean;
  },
  notes: string[],
): Promise<PortainerDifference[]> {
  const branch = deployBranchOf(input.plan);
  const where = `${branch} branch of ${input.repo}`;
  let sha: string | undefined;
  try {
    sha = await input.git.remoteBranchSha(branch);
  } catch {
    notes.push(
      `OpsCrew could not read the ${where} (check that this computer can reach GitHub with \`git ls-remote origin\`), so it did not compare it.`,
    );
    return [];
  }
  if (sha === undefined) {
    return input.appStackExists
      ? [
          {
            area: "deploy-branch",
            title: `The ${where} is missing, but the app's stack in Portainer deploys from it`,
            detail:
              "Portainer cannot redeploy the app until the branch is back: the next run of the deploy workflow writes it again (re-run the latest deploy in GitHub Actions, or merge a change).",
          },
        ]
      : [];
  }
  const file = await deployBranchFile(deps, branch, sha);
  if (file === undefined) {
    notes.push(
      `OpsCrew could not read ${DEPLOY_COMPOSE_FILE} on the ${where}, so it did not compare it.`,
    );
    return [];
  }
  const text = file.trimEnd();
  if (text === renderPlaceholderStack(input.plan).content.trimEnd()) {
    return [
      {
        area: "deploy-branch",
        title: `The ${where} still holds the placeholder OpsCrew created`,
        detail:
          "The deploy workflow has not deployed the app yet: merge the deploy pull request (or re-run the deploy workflow), and it writes the app's stack file there.",
      },
    ];
  }
  if (text.startsWith(PORTAINER_STAGE_MARK)) {
    return [
      {
        area: "deploy-branch",
        title: `The last deploy stopped before the app's new version: the ${where} holds a stage of it`,
        detail:
          "The version before goes on running beside the new data services, unless a deploy is running right now. Its run of the deploy workflow in GitHub Actions says what stopped it. Fix that, then push, or run the workflow again: it goes on to the new version.",
      },
    ];
  }
  const image = imageIn(text);
  const appImage = `${ghcrImageFor(input.repo, input.plan.app.key)}@sha256:`;
  if (image === undefined || !image.startsWith(appImage)) {
    return [
      {
        area: "deploy-branch",
        title:
          image === undefined
            ? `${DEPLOY_COMPOSE_FILE} on the ${where} names no image of the app pinned by digest`
            : `${DEPLOY_COMPOSE_FILE} on the ${where} runs ${image}, which is not the app's image`,
        detail:
          "It was changed outside the deploy workflow. The next run of the deploy workflow writes the app's stack file again; until then Portainer deploys what the branch holds.",
      },
    ];
  }
  if (input.template === undefined) return [];
  // A rollback's dispatch writes the release switch `skip`, every other deploy `run`.
  const template = input.template.trimEnd();
  const written = [template, template.replaceAll(PORTAINER_RELEASE_PLACEHOLDER, "skip")].map(
    // On a Swarm, the file also names the deploy that wrote it.
    (form) => fillPortainerStack(form, image, /^ *OPSCREW_RUN: (\S+)$/m.exec(text)?.[1]),
  );
  if (!written.includes(text)) {
    return [
      {
        area: "deploy-branch",
        title: `${DEPLOY_COMPOSE_FILE} on the ${where} differs from OpsCrew's template with the image ${image}`,
        detail:
          "It was changed by hand, or written from an older template. The next run of the deploy workflow writes it again from the committed template; until then Portainer deploys what the branch holds.",
      },
    ];
  }
  return [];
}

/**
 * `opscrew drift` for the user's Portainer (FR-1013), read-only: the generated files against what
 * OpsCrew renders; the Cloudflare root (when the plan has one) with a refresh-only and a normal
 * plan, Portainer's address only in the sensitive `TF_VAR_portainer_origin` and the host's (for
 * the app's records OpsCrew manages) only in `TF_VAR_server_ipv4`/`_ipv6`; then, through the
 * pinned client, the stacks OpsCrew created against what it sets up now: their files, the
 * variables' names and (with the value key on this computer) their values as keyed fingerprints,
 * the webhook (`AutoUpdate`), the registry entry, and the redeploy mode; and the deploy branch's
 * head against the committed template with its image. Nothing is created: no value key, webhook,
 * token or generated value. No value, token or Portainer address reaches the report.
 */
export async function portainerDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions,
): Promise<DriftReport> {
  const services = options.services ?? {};
  const target = portainerTarget(plan.target);
  const root = portainerCloudflare(plan) ?? { appTunnel: false, webhook: false, records: false };
  const hasRoot = root.appTunnel || root.webhook || root.records;
  const bucket = providerBucket(plan);
  const usesCloudflare = hasRoot || bucket?.provider === "r2";
  const statePath = tfstateFile(deps.paths);
  const stateKind = hasRoot ? await inspectState(deps, statePath) : undefined;

  // 1. Credentials: Portainer's token and connection, GitHub, Cloudflare when the plan has a
  // tunnel or an R2 bucket.
  deps.reporter.step(
    usesCloudflare
      ? "Checking your Portainer, Cloudflare and GitHub access"
      : "Checking your Portainer and GitHub access",
  );
  const connection = await requirePortainerConnection(deps, plan);
  const token = requirePortainerToken(deps);
  const git = gitClient(deps);
  const github = await setupGitHub(deps, git, services);
  const repository = await github.api.getRepo(github.owner, github.repo);
  const repo = `${github.owner}/${github.repo}`;
  const cloudflare = usesCloudflare
    ? await setupCloudflare(deps, plan, services, { foreignRecords: "report" })
    : undefined;
  const cloudflareRules = await cloudflareRulesDrift(deps, services);
  const current = withCloudflareZone(plan, cloudflare);

  // 2. The generated files against what OpsCrew renders (no deploy key on this target).
  deps.reporter.step("Comparing the generated files with what OpsCrew renders from the plan");
  const ctx = await deploymentRenderContext(deps, {
    plan: current,
    builderBranch: await builderBranch(deps.paths, current),
    requirements: await readRequirements(deps),
    github,
    deployPublicKey: "",
    cloudflare,
  });
  const rendered = deploymentFiles(current, ctx);
  // On a Swarm, the stack template is the Swarm stack on the node provision recorded; without
  // that record there is no stack file to compare (SWARM_NO_PIN_NOTE).
  const pinned = target.swarm === true ? await readSwarmDataNode(deps.paths) : undefined;
  const files =
    pinned !== undefined
      ? withSwarmTemplate(rendered, portainerSwarmStack(current, ctx, pinned))
      : target.swarm === true
        ? rendered.filter((file) => file.path !== portainerStackTemplatePath(current))
        : rendered;
  const diff = await diffRenderedFiles(deps.paths.root, files, { version: deps.version });
  const changedFiles = diff.changed.map((file) => file.path);
  const editedFiles = diff.changed
    .filter((file) => diff.states?.[file.path] === "edited")
    .map((file) => file.path);
  // With the committed copy's newer pins kept, as the deploy workflow writes the branch from it.
  const template = [...diff.created, ...diff.changed, ...diff.unchanged].find(
    (file) => file.path === portainerStackTemplatePath(current),
  )?.content;

  // 3. The Cloudflare root: refresh-only and normal plans, both discarded.
  const { engine, env } = await driftEngine(deps, current, options, stateKind);
  delete env.TF_VAR_portainer_origin;
  let drift: ResourceDrift[] = [];
  let pending: ResourceChange[] = [];
  let outputs: Record<string, unknown> | undefined;
  const notes: string[] = [];
  if (target.swarm === true && pinned === undefined) notes.push(SWARM_NO_PIN_NOTE);
  const differences: PortainerDifference[] = [];
  if (hasRoot) {
    if (root.webhook) setPortainerOrigin(deps.redactor, env, connection.url);
    await setPortainerRecordsAddress(deps.paths, plan, env);
    const compared = await compareInfrastructure(deps, {
      plan: current,
      engine,
      engineEnv: env,
      statePath,
      mirrored: {},
      changedFiles,
    });
    drift = compared.drift;
    pending = compared.pending;
    notes.push(...compared.notes);
    outputs = await compared.outputs();
  } else if ((await stateContents(deps, statePath, async () => engine)) !== "nothing") {
    // An earlier setup's Cloudflare resources count only while the state holds managed resources:
    // a removal leaves an empty state (encrypted or not). A state the engine cannot read counts too.
    differences.push({
      area: "cloudflare",
      title:
        "The infrastructure state still holds what an earlier setup of this app created in Cloudflare (its Cloudflare Tunnel, DNS records or Access)",
      detail:
        "This setup no longer uses them: `opscrew provision` shows a plan that removes them, and nothing changes until you approve it.",
    });
  } else {
    notes.push(NO_CLOUDFLARE_NOTE);
  }

  // 3b. The app's bucket at a provider, once created (FR-1331).
  const storageKey = await knownStorageKey(deps, plan);
  const storage = await storageDrift(deps, {
    plan: current,
    engine,
    engineEnv: env,
    changedFiles,
    key: async () => storageKey,
  });
  drift = [...drift, ...storage.drift];
  pending = [...pending, ...storage.pending];
  notes.push(...storage.notes);

  // 4. Portainer, read-only through the pinned client.
  const valueKey = (await exists(portainerValueKeyFile(deps.paths)))
    ? await ensurePortainerValueKey(deps)
    : undefined;
  const { facts } = await inspectRecordedPortainer(deps, {
    plan,
    target,
    connection,
    token,
    client: services.portainer?.client,
    ...(valueKey !== undefined ? { valueKey } : {}),
    step: "Inspecting your Portainer (read-only)",
    detail: "drift",
  });
  if (facts.findings.length > 0) {
    const again = "Then run `opscrew drift` again.";
    throw adapterBlocked({
      cannot: "OpsCrew cannot check your Portainer",
      nothing: "compared nothing there",
      findings: facts.findings.map((finding) => ({
        ...finding,
        message: deps.redactor.redact(finding.message),
      })),
      blocked: [],
      extraHint: again,
      fallbackHint: again,
    });
  }
  // On a Swarm, the stack provision sets up: on the recorded node (a refusal when Portainer now
  // reaches another), else on the node Portainer reaches, which provision records.
  const swarmPinNodeId =
    target.swarm === true
      ? await swarmDataNode(deps.paths, current, facts, "opscrew provision")
      : undefined;
  const swarm =
    swarmPinNodeId !== undefined ? portainerSwarmStack(current, ctx, swarmPinNodeId) : undefined;
  const arch = facts.environment?.arch;
  if (arch !== undefined && arch !== target.arch) {
    differences.push({
      area: "portainer",
      title: `Your Portainer environment runs on ${arch}, but opscrew/plan.yaml builds the app for ${target.arch}`,
      detail: `Run \`opscrew design\` again so OpsCrew builds the image for ${arch}, then \`opscrew provision\`.`,
    });
  }

  const publicImage = connection.publicImage ?? false;
  let fingerprints: DesiredValueFingerprints | undefined;
  if (valueKey === undefined) {
    notes.push(NO_VALUE_KEY_NOTE);
  } else {
    fingerprints = await desiredFingerprints(
      deps,
      {
        key: valueKey,
        plan: current,
        target,
        facts,
        connection,
        outputs,
        repositoryPrivate: repository.private,
        imagePrivate: !publicImage,
        inspectCertificate: services.portainer?.inspectCertificate ?? inspectCertificate,
        storage: knownStorageLogin(plan, storageKey, cloudflare),
        swarm,
      },
      notes,
      differences,
    );
  }
  const standalone = desiredStacks(current, {
    connection,
    github,
    committed: await committedStackPins(deps.paths.root, current),
    repositoryPrivate: repository.private,
    imagePrivate: !publicImage,
    ...(fingerprints !== undefined
      ? {
          fingerprints,
          previousValues: heldPreviousValues(current, fingerprints.app),
        }
      : {}),
  });
  // On a Swarm, the stack's variables, configs and volumes are the Swarm stack's.
  const desired =
    swarm === undefined
      ? standalone
      : withSwarmStack(
          standalone,
          swarm,
          fingerprints === undefined ? [] : heldPreviousValues(current, fingerprints.app),
        );
  differences.push(...stackDifferences(planStacks(facts, desired)));

  // B3: check static non-Git Swarm autoscaler stack (`opscrew-<app>-scaler`) drift on Portainer Swarm.
  if (target.swarm === true) {
    const scalerName = swarmScalerStackName(current.app.name);
    const scalerStack = facts.stacks.find((s) => s.name === scalerName);
    if (current.scaling?.swarmAutoscale !== undefined) {
      if (scalerStack === undefined) {
        differences.push({
          area: "portainer",
          title: `Swarm autoscaler stack ${scalerName} is missing in Portainer`,
          detail: "Run `opscrew provision` to deploy the static non-Git autoscaler stack.",
        });
      } else if (scalerStack.status !== 1) {
        differences.push({
          area: "portainer",
          title: `Swarm autoscaler stack ${scalerName} is not active in Portainer`,
          detail: "Run `opscrew provision` to restore the static non-Git autoscaler stack.",
        });
      } else if (scalerStack.file !== undefined && swarmPinNodeId !== undefined) {
        const expected = renderSwarmScalerStack(current, {
          dataNodeId: swarmPinNodeId,
          nodeCount: facts.environment?.swarm?.nodes ?? 1,
          pricing: {
            billing: "kept",
            monthlyTotal: current.cost.monthly.amount,
            currency: current.scaling.swarmAutoscale.monthlyBudgetCap.currency,
          },
          gateScript: SWARM_GATE_SCRIPT,
        });
        if (sha256Hex(scalerStack.file) !== expected.stackSha256) {
          differences.push({
            area: "portainer",
            title: `Swarm autoscaler stack ${scalerName} differs from opscrew/plan.yaml`,
            detail: "Run `opscrew provision` to update the static non-Git autoscaler stack.",
          });
        }
      }
    } else if (
      scalerStack !== undefined &&
      scalerStack.file?.includes(SWARM_SCALER_MANAGED_MARKER) === true
    ) {
      differences.push({
        area: "portainer",
        title: `Swarm autoscaler stack ${scalerName} is still present after removal from plan.yaml`,
        detail: "Run `opscrew provision` to remove it.",
      });
    }
    const swarmId = facts.environment?.swarm?.id;
    if (swarmId !== undefined && swarmPinNodeId !== undefined) {
      const addons = await portainerSwarmAddonDifferences(
        deps,
        current,
        portainerClientFor(deps, { connection, token, client: services.portainer?.client }),
        { environmentId: target.environmentId, swarmId, dataNodeId: swarmPinNodeId },
        services,
      );
      differences.push(
        ...addons.map(({ title, detail }) => ({ area: "portainer" as const, title, detail })),
      );
    }
  }

  // 5. The deploy branch's head against the committed template with its image.
  differences.push(
    ...(await deployBranchDifferences(
      deps,
      {
        git,
        plan: current,
        template,
        repo,
        appStackExists: recordedStack(connection, facts, "app") !== undefined,
      },
      notes,
    )),
  );

  const workflows = await workflowDrift(deps, current, { github: github.api }, undefined, {
    owner: github.owner,
    repo: github.repo,
  });

  return finishDriftReport(deps, plan, {
    drift,
    pending,
    files: {
      changed: changedFiles,
      created: diff.created.map((file) => file.path),
      ...(editedFiles.length > 0 ? { edited: editedFiles } : {}),
    },
    foreignDnsRecords: cloudflare?.foreignRecords ?? [],
    portainer: {
      environment: facts.environment?.name ?? connection.environmentName,
      differences: differences.map((item) => ({
        area: item.area,
        title: deps.redactor.redact(item.title),
        ...(item.detail !== undefined ? { detail: deps.redactor.redact(item.detail) } : {}),
      })),
    },
    ...(cloudflareRules !== undefined ? { cloudflareRules } : {}),
    ...(workflows !== undefined ? { workflows } : {}),
    engine: engine.info,
    provider: "portainer",
    notes,
  });
}
